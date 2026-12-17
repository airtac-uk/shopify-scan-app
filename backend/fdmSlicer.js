'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { layoutOrientedFdmPlate } = require('./fdmPlateLayout');

const VERSION = 3;
const FDM_FILAMENT_USAGE_VERSION = 2;
const DEFAULT_FDM_POLICY = Object.freeze({ normalPartSpacingMm: 1, partSpacingMultiplier: 1.25,
  process: Object.freeze({ layer_height: 0.2, wall_loops: 4, enable_support: true, support_on_build_plate_only: true,
    support_critical_regions_only: true, support_threshold_angle: 45 }),
  filament: Object.freeze({ filament_colour: '#000000' }),
  h2sCooling: Object.freeze({ fan_min_speed: 100, fan_max_speed: 100, overhang_fan_speed: 100, slow_down_for_layer_cooling: true }) });
const WORKSHOP_PROFILES = Object.freeze({
  H2S: Object.freeze({ machine: 'Bambu Lab H2S 0.4 nozzle', process: '0.20mm Standard @BBL H2S', filament: 'Bambu PLA Basic @BBL H2S' }),
  H2D: Object.freeze({ machine: 'Bambu Lab H2D 0.4 nozzle', process: '0.20mm Standard @BBL H2D', filament: 'Bambu PLA Basic @BBL H2D' }),
  X1C: Object.freeze({ machine: 'Bambu Lab X1 Carbon 0.4 nozzle', process: '0.20mm Standard @BBL X1C', filament: 'Bambu PLA Basic @BBL X1C' }),
});
const MAX_PROFILE_BYTES = 4 * 1024 * 1024;
const LIMITS = Object.freeze({ maxArchiveBytes: 1024 * 1024 * 1024,
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024, maxEntries: 5000,
  maxEntryBytes: 1024 * 1024 * 1024, maxXmlBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 500, maxVertices: 1000000, maxExpandedVertices: 2000000 });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  : Array.isArray(value) ? value.map(stable) : value;
const fail = (message, code = 'FDM_PREPARATION_INVALID', status = 422) =>
  Object.assign(new Error(message), { code, status });
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const values = value => Array.isArray(value) ? value : value == null ? [] : [value];
function colourHex(value) {
  const match = /^#?([0-9a-f]{6})(?:ff)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const colour = `#${match[1].toUpperCase()}`;
  return colour === '#161616' ? '#000000' : colour;
}
const trustedFeedRouting = recipe => ['reported', 'operator'].includes(recipe.routingSource);
const preserveFilePalette = recipe => recipe.dispatchMode === 'printer_screen' || trustedFeedRouting(recipe);
function singleColourApproved(recipe, definitions = recipe.filamentDefinitions) {
  return recipe.singleColourPlateConfirmed === true || recipe.routingSource === 'operator'
    || recipe.routingSource === 'reported' && Array.isArray(definitions)
      && definitions.every(entry => typeof entry.used === 'boolean') && definitions.filter(entry => entry.used).length === 1;
}
function selectedColour(recipe) {
  if (recipe.mode === 'multi_colour' || preserveFilePalette(recipe)) return null;
  if (recipe.colourHex == null && !recipe.colour) return null;
  if (recipe.colourHex == null && /^black$/i.test(String(recipe.colour).trim())) return '#000000';
  if (typeof recipe.colourHex !== 'string' || !/^#[0-9a-f]{6}$/i.test(recipe.colourHex)) {
    throw fail('Choose and verify a six-digit filament colour for this job.', 'FDM_COLOUR_REQUIRED');
  }
  return colourHex(recipe.colourHex);
}

function absolute(value, name) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) throw fail(`${name} is required.`);
  return path.resolve(value);
}

function buildSlicerArgs({ inputPath, outputPath, machineProfilePath, processProfilePath,
  filamentProfilePaths, plateIndex, dataDir }) {
  if (!Number.isSafeInteger(plateIndex) || plateIndex < 1) throw fail('Choose one prepared plate to slice.');
  if (!Array.isArray(filamentProfilePaths) || !filamentProfilePaths.length || filamentProfilePaths.length > 16) {
    throw fail('Explicit filament profiles are required.');
  }
  const profile = (value, label) => {
    const resolved = absolute(value, label);
    if (resolved.includes(';')) throw fail('Profile paths cannot contain a semicolon.');
    return resolved;
  };
  return ['--orient', '0', '--arrange', '0', ...(dataDir ? ['--datadir', absolute(dataDir, 'Isolated slicer data directory')] : []), '--load-settings',
    [profile(machineProfilePath, 'Machine profile'), profile(processProfilePath, 'Process profile')].join(';'),
    '--load-filaments', filamentProfilePaths.map(value => profile(value, 'Filament profile')).join(';'),
    '--slice', String(plateIndex), '--export-3mf', absolute(outputPath, 'Output file'), absolute(inputPath, 'Input file')];
}

function runProcess(command, args, { cwd, input, env, timeoutMs = 30000, maxOutputBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', size = 0, stopped = false;
    const stop = error => { if (stopped) return; stopped = true; child.kill('SIGKILL'); reject(error); };
    const timer = setTimeout(() => stop(fail('Offline file preparation timed out.', 'FDM_SLICER_TIMEOUT', 504)), timeoutMs);
    child.on('error', () => { clearTimeout(timer); if (!stopped) { stopped = true; reject(fail('The configured offline preparation tool is unavailable.', 'FDM_SLICER_UNAVAILABLE', 503)); } });
    for (const [stream, append] of [[child.stdout, text => { stdout += text; }], [child.stderr, text => { stderr += text; }]]) {
      stream.on('data', data => { size += data.length; if (size > maxOutputBytes) return stop(fail('The preparation tool returned too much output.', 'FDM_SLICER_OUTPUT_LIMIT')); append(data.toString('utf8')); });
    }
    child.on('close', (code, signal) => { clearTimeout(timer); if (!stopped) { stopped = true; resolve({ code, signal, stdout, stderr }); } });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

// No archive entry is extracted. Python's isolated standard-library process
// bounds ZIP expansion and XML parsing independently of the slicer process.
const INSPECT_ARCHIVE = String.raw`
import sys,json,zipfile,pathlib,stat,hashlib,math,xml.etree.ElementTree as E,re,tempfile,struct,gc
def inspect_file(c):
 p=c['file']; lim=c['limits']; selected=c['plateIndex']; audit=bool(c.get('compareFile'))
 spool=tempfile.TemporaryFile() if audit else None; current_meshes=[]; audit_instances=[]; current_linears=[]; pose_linears=[]
 if pathlib.Path(p).stat().st_size>lim['maxArchiveBytes']: raise ValueError('Archive is too large')
 z=zipfile.ZipFile(p); infos=z.infolist()
 if len(infos)>lim['maxEntries']: raise ValueError('Too many archive entries')
 names={}; total=0
 for i in infos:
  n=i.filename
  if not n or '\\' in n or n.startswith('/') or ':' in n or any(v in ('.','..') for v in n.split('/')): raise ValueError('Unsafe archive path')
  if n.lower() in names: raise ValueError('Duplicate archive path')
  mode=i.external_attr>>16
  if stat.S_ISLNK(mode) or (mode and stat.S_IFMT(mode) not in (0,stat.S_IFREG,stat.S_IFDIR)): raise ValueError('Archive links are not allowed')
  if i.flag_bits&1: raise ValueError('Encrypted archives are not supported')
  if i.file_size>lim['maxEntryBytes'] or i.file_size>max(i.compress_size,1)*lim['maxCompressionRatio']: raise ValueError('Archive expansion limit exceeded')
  total+=i.file_size
  if total>lim['maxUncompressedBytes']: raise ValueError('Archive expansion limit exceeded')
  names[n.lower()]=i
 gcode_path='Metadata/plate_'+str(selected)+'.gcode'; info=names.get(gcode_path.lower())
 def read(n,maximum):
  i=names.get(n.lower())
  if not i: return None
  if i.file_size>maximum: raise ValueError('Metadata size limit exceeded')
  with z.open(i) as f: b=f.read(maximum+1)
  if len(b)>maximum: raise ValueError('Metadata size limit exceeded')
  return b
 def xml(n):
  b=read(n,lim['maxXmlBytes'])
  if b is None: return None
  if re.search(br'<!\s*(DOCTYPE|ENTITY)',b,re.I): raise ValueError('XML entity declarations are not allowed')
  return E.fromstring(b)
 def local(tag): return tag.split('}')[-1]
 def children(el,name): return [v for v in el if local(v.tag)==name]
 def meta(el): return {v.attrib.get('key',v.attrib.get('name','')):v.attrib.get('value',v.text or '') for v in el if local(v.tag) in ('metadata','header_item')}
 for n in names:
  if n.endswith('.rels'):
   rel=xml(names[n].filename)
   if any(v.attrib.get('TargetMode','').lower()=='external' for v in rel.iter()): raise ValueError('External archive relationships are not supported')
 project={}; raw={}; b=read('Metadata/project_settings.config',4*1024*1024)
 if b:
  raw=json.loads(b.decode('utf-8-sig'))
  for key in ('printer_model','printer_settings_id','nozzle_diameter','filament_type','filament_settings_id','filament_colour'):
   v=raw.get(key)
   if isinstance(v,(str,int,float,list)): project[key]=v
 model_config=xml('Metadata/model_settings.config'); plates=[]
 if model_config is not None: plates=[v for v in model_config.iter() if local(v.tag)=='plate']
 plate=None
 for v in plates:
  md=meta(v); index=md.get('plater_id',md.get('index'))
  if index is not None and int(index)==selected:
   if plate is not None: raise ValueError('Duplicate plate metadata')
   plate=v
 if plates and plate is None: raise ValueError('Selected plate does not exist')
 if not plates and selected!=1 and not info: raise ValueError('This file has no explicit plate selection metadata')
 chosen=None
 if plate is not None:
  chosen=set()
  for v in plate.iter():
   if local(v.tag)=='model_instance':
    md=meta(v)
    if 'object_id' not in md or 'instance_id' not in md: raise ValueError('Incomplete plate instance metadata')
    pair=(md['object_id'],int(md['instance_id']))
    if pair in chosen: raise ValueError('Duplicate selected instance')
    chosen.add(pair)
  if not chosen and not info: raise ValueError('Selected plate contains no model instances')
 slice_config=xml('Metadata/slice_info.config'); slice_data={}; slice_materials=[]
 if slice_config is not None:
  for v in slice_config.iter():
   if local(v.tag)=='plate' and int(meta(v).get('index',meta(v).get('plater_id','0')))==selected:
    md=meta(v)
    for k in ('printer_model_id','nozzle_diameters','filament_maps','filament_volume_maps'): 
     if k in md: slice_data[k]=md[k]
    for f in v.iter():
     if local(f.tag)=='filament' and f.attrib.get('type'): slice_materials.append({'id':f.attrib.get('id'), 'type':f.attrib['type'],'color':f.attrib.get('color')})
 models={}; vertex_count=0; expanded_vertices=0; current_bounds=None; filament_assignments=[]
 usage_instances=[]; current_usage_meshes=[]; usage_uncertain=False
 def material_attrs(el):
  return any(local(k) in ('pid','pindex','p1','p2','p3') or any(word in local(k).lower() for word in ('paint','filament','extruder','mmu_')) for k in el.attrib)
 if model_config is not None:
  for ob in model_config:
   if local(ob.tag)!='object': continue
   if chosen is not None and not any(pair[0]==ob.attrib.get('id') for pair in chosen): continue
   def collect_assignments(el,path):
    md=meta(el)
    relevant={k:v for k,v in md.items() if k in ('extruder','filament_id','filament_index')}
    if relevant: filament_assignments.append(['settings',path,relevant])
    for i,child in enumerate(el):
     if local(child.tag) not in ('metadata','header_item'): collect_assignments(child,path+'/'+local(child.tag)+':'+child.attrib.get('id',str(i)))
   collect_assignments(ob,'object:'+ob.attrib.get('id',''))
 def get_model(n):
  nonlocal vertex_count
  if n in models: return models[n]
  root=xml(n)
  if root is None: raise ValueError('Missing model geometry')
  if local(root.tag)!='model' or root.attrib.get('unit','millimeter')!='millimeter': raise ValueError('Only millimetre 3MF models are supported')
  objects={}
  for res in children(root,'resources'):
   for ob in children(res,'object'):
    oid=ob.attrib.get('id')
    if not oid or oid in objects: raise ValueError('Invalid model object identifiers')
    objects[oid]=ob
  for v in root.iter():
   if local(v.tag)=='vertex': vertex_count+=1
  if vertex_count>lim['maxVertices']: raise ValueError('Model geometry limit exceeded')
  models[n]=(root,objects); return models[n]
 identity=(1.,0.,0.,0.,1.,0.,0.,0.,1.,0.,0.,0.)
 def transform(v):
  if v is None: return identity
  a=tuple(float(x) for x in v.split())
  if len(a)!=12 or not all(math.isfinite(x) for x in a): raise ValueError('Invalid model transform')
  return a
 def apply(v,t): return (v[0]*t[0]+v[1]*t[3]+v[2]*t[6]+t[9],v[0]*t[1]+v[1]*t[4]+v[2]*t[7]+t[10],v[0]*t[2]+v[1]*t[5]+v[2]*t[8]+t[11])
 def geom(n,oid,chain,visiting):
  nonlocal expanded_vertices,current_bounds,current_meshes,current_linears,current_usage_meshes,usage_uncertain
  key=(n,oid)
  if key in visiting or len(visiting)>64: raise ValueError('Cyclic model components')
  _,obs=get_model(n); ob=obs.get(oid)
  if ob is None: raise ValueError('Missing component geometry')
  if material_attrs(ob): usage_uncertain=True
  result=[]
  for mesh in children(ob,'mesh'):
   current_usage_meshes.append({'id':oid,'model':n,'type':ob.attrib.get('type','model')})
   if material_attrs(mesh): usage_uncertain=True
   h=hashlib.sha256(); verts=[]
   for vs in children(mesh,'vertices'):
    for v in children(vs,'vertex'):
     if material_attrs(v): usage_uncertain=True
     expanded_vertices+=1
     if expanded_vertices>lim['maxExpandedVertices']: raise ValueError('Expanded component geometry limit exceeded')
     p=tuple(float(v.attrib[a]) for a in ('x','y','z'))
     if not all(math.isfinite(x) for x in p): raise ValueError('Invalid mesh vertex')
     for tr in reversed(chain): p=apply(p,tr)
     if not all(math.isfinite(x) and abs(x)<1000000 for x in p): raise ValueError('Invalid world coordinates')
     if current_bounds is None: current_bounds=[list(p),list(p)]
     else:
      current_bounds=[[min(current_bounds[0][i],p[i]) for i in range(3)],[max(current_bounds[1][i],p[i]) for i in range(3)]]
     verts.append(p); h.update(json.dumps([round(x,5) for x in p],separators=(',',':')).encode())
   triangle_count=0; topology=hashlib.sha256(); painted=[]
   for ts in children(mesh,'triangles'):
    for tr in children(ts,'triangle'):
     if material_attrs(tr): usage_uncertain=True
     ids=[int(tr.attrib[k]) for k in ('v1','v2','v3')]
     if any(i<0 or i>=len(verts) for i in ids): raise ValueError('Invalid mesh triangle')
     encoded=json.dumps(ids,separators=(',',':')).encode(); h.update(encoded); topology.update(encoded); triangle_count+=1
     paint={local(k):v for k,v in tr.attrib.items() if local(k) in ('paint_color','pid','p1','p2','p3')}
     if paint: painted.append([triangle_count,paint])
   if painted: filament_assignments.append(['triangles',topology.hexdigest(),painted])
   if not verts or not triangle_count: raise ValueError('Empty selected geometry')
   linear=[]
   for basis in ((1.,0.,0.),(0.,1.,0.),(0.,0.,1.)):
    direction=basis
    for tr in reversed(chain): direction=apply(direction,tr[:9]+(0.,0.,0.))
    linear.extend(direction)
   current_linears.append([round(value,12) for value in linear])
   if audit:
    offset=spool.tell()
    for vertex in verts: spool.write(struct.pack('<ddd',*vertex))
    current_meshes.append({'offset':offset,'vertices':len(verts),'topology':topology.hexdigest(),'linear':linear})
   result.append(h.hexdigest())
  for cs in children(ob,'components'):
   for co in children(cs,'component'):
    if material_attrs(co): usage_uncertain=True
    target=n
    for k,v in co.attrib.items():
     if local(k)=='path':
      if ':' in v or '\\' in v: raise ValueError('External component path')
      target=str(pathlib.PurePosixPath(v.lstrip('/'))) if v.startswith('/') else str(pathlib.PurePosixPath(n).parent/pathlib.PurePosixPath(v))
      if any(x=='..' for x in target.split('/')): raise ValueError('Unsafe component path')
    result.extend(geom(target,co.attrib['objectid'],chain+[transform(co.attrib.get('transform'))],visiting|{key}))
  if not result: raise ValueError('Selected object has no geometry')
  return sorted(result)
 root=get_model('3D/3dmodel.model')[0] if '3d/3dmodel.model' in names else None
 poses=[]; bounds=[]; counters={}; found=set()
 for build in children(root,'build') if root is not None else []:
  for item in children(build,'item'):
   oid=item.attrib.get('objectid'); index=counters.get(oid,0); counters[oid]=index+1; pair=(oid,index)
   if chosen is not None and pair not in chosen: continue
   found.add(pair)
   if item.attrib.get('printable','1')=='0': continue
   if material_attrs(item): usage_uncertain=True
   current_bounds=None; current_meshes=[]; current_linears=[]; current_usage_meshes=[]
   poses.append(geom('3D/3dmodel.model',oid,[transform(item.attrib.get('transform'))],set()))
   usage_instances.append((oid,current_usage_meshes))
   bounds.append(current_bounds)
   pose_linears.append(sorted(current_linears))
   if audit: audit_instances.append({'linear':transform(item.attrib.get('transform'))[:9],'meshes':current_meshes})
 if root is not None and chosen is not None and found!=chosen: raise ValueError('Plate instances do not match model geometry')
 if not poses and not info: raise ValueError('Selected plate contains no printable geometry')
 def infer_unsliced_usage():
  # Infer only an explicit, ordinary Bambu object assignment. A palette is
  # never evidence of use, and unsupported material mechanisms stay unknown.
  if info or chosen is None or plate is None or not usage_instances or usage_uncertain: return None
  count=max([len(raw[k]) if isinstance(raw.get(k),list) else 1 if raw.get(k) is not None else 0 for k in ('filament_type','filament_colour','filament_settings_id')])
  if count<1 or count>16: return None
  selectors=('wall_filament','sparse_infill_filament','solid_infill_filament','support_filament','support_interface_filament')
  if any(str(raw.get(k,''))!='0' for k in selectors): return None
  for k in ('support_material_extruder','support_material_interface_extruder'):
   if k in raw and str(raw[k])!='0': return None
  if raw.get('colorprint_heights') or raw.get('template_custom_gcode'): return None
  if any('custom_gcode' in n or 'layer_config' in n for n in names): return None
  sequence=read('Metadata/filament_sequence.json',4*1024*1024)
  if sequence is not None:
   try: seq=json.loads(sequence.decode('utf-8-sig')).get('plate_'+str(selected))
   except Exception: return None
   if not isinstance(seq,dict) or any(seq.values()): return None
  def routing_key(k): return any(word in k.lower() for word in ('filament','extruder','material','paint'))
  # Bambu can save the unused palette's physical nozzle map on the plate.
  # These explicit default maps do not assign any object to those filaments.
  palette_maps={}; map_nodes=set()
  for el in plate:
   if local(el.tag) not in ('metadata','header_item'): continue
   k=el.attrib.get('key',el.attrib.get('name',''))
   if k not in ('filament_map_mode','filament_maps','filament_volume_maps'): continue
   if k in palette_maps: return None
   palette_maps[k]=el.attrib.get('value',el.text or ''); map_nodes.add(el)
  if 'filament_map_mode' in palette_maps and palette_maps['filament_map_mode']!='Auto For Flush': return None
  for k,default in (('filament_maps','1'),('filament_volume_maps','0')):
   if k in palette_maps:
    mapped=re.split(r'[;,\s]+',palette_maps[k].strip())
    if len(mapped)!=count or any(v!=default for v in mapped): return None
  for el in plate.iter():
   if el not in map_nodes and local(el.tag) in ('metadata','header_item') and routing_key(el.attrib.get('key',el.attrib.get('name',''))): return None
  configs={}
  for el in model_config:
   if local(el.tag)=='object': configs.setdefault(el.attrib.get('id'),[]).append(el)
  used=set()
  for oid,meshes in usage_instances:
   candidates=configs.get(oid,[])
   if len(candidates)!=1: return None
   ob=candidates[0]
   assignments=[el for el in ob if local(el.tag) in ('metadata','header_item') and el.attrib.get('key',el.attrib.get('name'))=='extruder']
   if len(assignments)!=1: return None
   setting=assignments[0]; value=setting.attrib.get('value',setting.text or '')
   if not re.fullmatch(r'[1-9][0-9]*',str(value)) or int(value)>count: return None
   for el in ob.iter():
    if el is not setting and local(el.tag) in ('metadata','header_item') and routing_key(el.attrib.get('key',el.attrib.get('name',''))): return None
   parts=children(ob,'part'); ids=[mesh['id'] for mesh in meshes]
   if len(set(ids))!=len(ids): return None
   mesh_by_id={mesh['id']:mesh for mesh in meshes}
   if parts:
    part_ids=[el.attrib.get('id') for el in parts]
    if len(set(part_ids))!=len(part_ids) or set(part_ids)!=set(ids): return None
    normal=0
    for part in parts:
     mesh=mesh_by_id[part.attrib.get('id')]
     if part.attrib.get('subtype')=='normal_part' and mesh['type']=='model': normal+=1
     elif part.attrib.get('subtype')!='support_blocker' or mesh['type']!='other': return None
    if not normal: return None
   elif len(meshes)!=1 or meshes[0]['id']!=oid or meshes[0]['type']!='model': return None
   used.add(int(value))
  return sorted(used) if used else None
 unsliced_used=infer_unsliced_usage()
 pose_hash=hashlib.sha256(json.dumps(sorted(poses),separators=(',',':')).encode()).hexdigest() if poses else None
 linear_hash=hashlib.sha256(json.dumps(sorted(pose_linears),separators=(',',':')).encode()).hexdigest() if poses else None
 assignment_hash=hashlib.sha256(json.dumps(sorted(filament_assignments,key=lambda item:json.dumps(item,sort_keys=True)),sort_keys=True,separators=(',',':')).encode()).hexdigest() if filament_assignments else None
 md5=None; headers={}
 if info:
  if info.file_size<1: raise ValueError('Selected G-code is empty')
  h=hashlib.md5(); prefix=b''; count=0
  with z.open(info) as f:
   while True:
    data=f.read(1024*1024)
    if not data: break
    count+=len(data)
    if count>lim['maxEntryBytes']: raise ValueError('G-code size limit exceeded')
    h.update(data)
    if len(prefix)<512*1024: prefix+=data[:512*1024-len(prefix)]
  md5=h.hexdigest()
  checksum=read(gcode_path+'.md5',128)
  if checksum and checksum.decode().strip().lower()!=md5: raise ValueError('G-code checksum does not match')
  for key in ('printer_model','nozzle_diameter','filament_type','filament_colour'):
   match=re.search(r'^;\s*'+key+r'\s*=\s*(.+)$',prefix.decode('utf-8','replace'),re.M)
   if match: headers[key]=match.group(1).strip()
 return {'platePath':gcode_path,'hasGcode':bool(info),'gcodeMd5':md5,'project':project,'slice':slice_data,'unslicedUsedFilamentIndices':unsliced_used,
  'sliceMaterials':slice_materials,'headers':headers,'poseFingerprint':pose_hash,'poseLinearFingerprint':linear_hash,'filamentAssignmentFingerprint':assignment_hash,'instanceCount':len(poses),'instanceBounds':bounds,
  '_audit':{'spool':spool,'instances':audit_instances}}
def compare_audits(first,second):
 a=first['_audit']; b=second['_audit']; tolerance=0.0001
 def signature(instance): return sorted((mesh['topology'],mesh['vertices']) for mesh in instance['meshes'])
 def matching(left,right):
  if signature(left)!=signature(right) or any(abs(x-y)>1e-10 for x,y in zip(left['linear'],right['linear'])): return None
  available=list(right['meshes']); largest=0.
  for mesh in left['meshes']:
   found=None
   for idx,candidate in enumerate(available):
    if (mesh['topology'],mesh['vertices'])!=(candidate['topology'],candidate['vertices']) or any(abs(x-y)>1e-10 for x,y in zip(mesh['linear'],candidate['linear'])): continue
    a['spool'].seek(mesh['offset']); b['spool'].seek(candidate['offset']); remaining=mesh['vertices']; maximum=0.
    while remaining:
     amount=min(remaining,4096); one=a['spool'].read(amount*24); two=b['spool'].read(amount*24)
     if len(one)!=amount*24 or len(two)!=amount*24: raise ValueError('Incomplete geometry audit')
     for p,q in zip(struct.iter_unpack('<ddd',one),struct.iter_unpack('<ddd',two)):
      maximum=max(maximum,max(abs(x-y) for x,y in zip(p,q)))
     if maximum>tolerance: break
     remaining-=amount
    if maximum<=tolerance: found=idx; largest=max(largest,maximum); break
   if found is None: return None
   available.pop(found)
  return largest
 if not a['instances'] or len(a['instances'])!=len(b['instances']): return {'matches':False,'maxDeviationMm':None,'toleranceMm':tolerance}
 remaining=list(b['instances']); largest=0.
 for instance in a['instances']:
  found=None
  for idx,candidate in enumerate(remaining):
   deviation=matching(instance,candidate)
   if deviation is not None: found=idx; largest=max(largest,deviation); break
  if found is None: return {'matches':False,'maxDeviationMm':None,'toleranceMm':tolerance}
  remaining.pop(found)
 return {'matches':True,'maxDeviationMm':largest,'toleranceMm':tolerance,'instanceCount':len(a['instances'])}
try:
 c=json.load(sys.stdin); first=inspect_file(c)
 if c.get('compareFile'):
  gc.collect(); second=inspect_file({**c,'file':c['compareFile']}); print(json.dumps(compare_audits(first,second)))
 else:
  first.pop('_audit',None); print(json.dumps(first))
except Exception as e:
 print(json.dumps({'error':str(e)[:200]})); sys.exit(2)
`;

async function inspectFdmArchive(filePath, { plateIndex = 1, pythonExecutable = 'python3', limits = {}, compareFile } = {}) {
  if (!Number.isSafeInteger(plateIndex) || plateIndex < 1) throw fail('Choose one prepared plate.');
  const merged = { ...LIMITS };
  for (const key of Object.keys(merged)) if (limits[key] != null) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > LIMITS[key]) throw fail('Archive limits must stay within the supported bounds.');
    merged[key] = limits[key];
  }
  const result = await runProcess(pythonExecutable, ['-I', '-c', INSPECT_ARCHIVE], {
    input: JSON.stringify({ file: absolute(filePath, '3MF file'), plateIndex, limits: merged,
      ...(compareFile ? { compareFile: absolute(compareFile, 'Compared 3MF file') } : {}) }), timeoutMs: 30000,
  });
  let value;
  try { value = JSON.parse(result.stdout); } catch (_) { throw fail('The 3MF archive could not be inspected.', 'FDM_ARCHIVE_INVALID'); }
  if (result.code !== 0 || value.error) throw fail(`The 3MF archive is not suitable for automatic preparation: ${value.error || 'invalid archive'}.`, 'FDM_ARCHIVE_INVALID');
  return value;
}

async function compareFdmPoses(beforePath, afterPath, options = {}) {
  return inspectFdmArchive(beforePath, { ...options, compareFile: afterPath });
}
async function posesPreserved(before, after, beforePath, afterPath, options) {
  if (before.instanceCount !== after.instanceCount || !before.poseFingerprint || !after.poseFingerprint) return false;
  if (before.poseLinearFingerprint !== after.poseLinearFingerprint) return false;
  return before.poseFingerprint === after.poseFingerprint || (await compareFdmPoses(beforePath, afterPath, options)).matches;
}

function readJson(file) {
  if (!fs.statSync(file).isFile() || fs.statSync(file).size > MAX_PROFILE_BYTES) throw fail('A trusted slicer profile is invalid.', 'FDM_PROFILE_INVALID');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { throw fail('A trusted slicer profile is invalid JSON.', 'FDM_PROFILE_INVALID'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('A trusted slicer profile must be an object.', 'FDM_PROFILE_INVALID');
  for (const key of Object.keys(data)) if (['__proto__', 'prototype', 'constructor'].includes(key)) throw fail('A slicer profile contains an invalid key.', 'FDM_PROFILE_INVALID');
  return data;
}

function resolveSlicerProfiles({ profileRoot, machine, process: processProfile, filaments }) {
  const root = fs.realpathSync(absolute(profileRoot, 'Trusted profile directory'));
  const index = new Map(), files = [];
  function inside(file) {
    const real = fs.realpathSync(file);
    if (!real.startsWith(`${root}${path.sep}`) || path.extname(real).toLowerCase() !== '.json') throw fail('Profile paths must stay inside the trusted profile directory.', 'FDM_PROFILE_PATH_INVALID');
    return real;
  }
  function scan(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        if (files.length >= 10000) throw fail('The trusted profile catalogue is too large.', 'FDM_PROFILE_INVALID');
        files.push(file);
      }
    }
  }
  scan(root);
  const docs = new Map();
  const profileType = (file, data) => data.type || (data.type == null && /template/i.test(data.name || path.basename(file))
    ? path.relative(root, file).split(path.sep)[0] : null);
  for (const file of files) {
    const data = readJson(file); docs.set(file, data);
    const type = profileType(file, data);
    if (!['machine', 'process', 'filament'].includes(type)) continue;
    for (const alias of new Set([data.name, data.setting_id, path.basename(file, '.json')].filter(value => typeof value === 'string' && value))) {
      const key = `${type}:${alias}`;
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(file);
    }
  }
  const locate = (reference, type, allowTemplate = false) => {
    if (typeof reference !== 'string' || !reference.trim() || /[\0\r\n;]/.test(reference)) throw fail(`Choose an explicit ${type} profile.`, 'FDM_PROFILE_REQUIRED');
    if (path.isAbsolute(reference) || reference.includes('/') || reference.includes('\\') || reference.endsWith('.json')) {
      const file = inside(path.isAbsolute(reference) ? reference : path.join(root, reference));
      const data = readJson(file);
      if (data.type !== type && !(allowTemplate && data.type == null && profileType(file, data) === type)) throw fail('The selected profile has the wrong type.', 'FDM_PROFILE_INVALID');
      return file;
    }
    const matches = [...(index.get(`${type}:${reference}`) || [])];
    if (matches.length !== 1) throw fail(`The ${type} profile is missing or ambiguous.`, 'FDM_PROFILE_REQUIRED');
    if (!allowTemplate && docs.get(matches[0]).type !== type) throw fail('Choose a typed preset; templates can only be included by trusted profiles.', 'FDM_PROFILE_INVALID');
    return matches[0];
  };
  const resolve = (reference, type, ancestors = new Set(), allowTemplate = false) => {
    const file = locate(reference, type, allowTemplate);
    if (ancestors.has(file) || ancestors.size > 64) throw fail('Slicer profile inheritance is cyclic or too deep.', 'FDM_PROFILE_INVALID');
    const next = new Set([...ancestors, file]), data = docs.get(file) || readJson(file);
    let full = {};
    const inherits = values(data.inherits).filter(Boolean);
    if (inherits.length > 1) throw fail('Multiple profile parents are not supported.', 'FDM_PROFILE_INVALID');
    for (const parent of inherits) full = { ...full, ...resolve(parent, type, next, allowTemplate) };
    for (const include of values(data.include).filter(Boolean)) full = { ...full, ...resolve(include, type, next, true) };
    const { inherits: ignoredParent, include: ignoredTemplates, ...own } = data;
    return { ...full, ...own };
  };
  if (!Array.isArray(filaments) || !filaments.length || filaments.length > 16) throw fail('Choose explicit filament profiles.', 'FDM_PROFILE_REQUIRED');
  const resolved = { machine: resolve(machine, 'machine'), process: resolve(processProfile, 'process'),
    filaments: filaments.map(reference => resolve(reference, 'filament')) };
  // Bundled presets describe the default nozzle variant; CLI loading also
  // requires its active value, unlike the GUI which fills this in on selection.
  if (!resolved.machine.nozzle_volume_type && Array.isArray(resolved.machine.default_nozzle_volume_type)) {
    if (resolved.machine.default_nozzle_volume_type.length !== values(resolved.machine.nozzle_diameter).length) throw fail('The machine preset has incomplete nozzle-volume settings.', 'FDM_PROFILE_INVALID');
    resolved.machine.nozzle_volume_type = [...resolved.machine.default_nozzle_volume_type];
  }
  return resolved;
}

function modelName(value) {
  const text = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (text.includes('H2S')) return 'H2S';
  if (text.includes('H2D') && !text.includes('H2DPRO')) return 'H2D';
  if (text.includes('X1CARBON') || text === 'X1C') return 'X1C';
  return null;
}
function materialName(value) {
  const name = String(value || '').trim().toUpperCase().replace(/[ _]+/g, '-');
  return name === 'PLA-BASIC' ? 'PLA' : name;
}

// These are Bambu profile keys, not arbitrary command-line arguments. String
// representation follows the installed JSON profiles; executable G-code and
// machine settings can only come from the trusted profile catalogue.
function applyProfileOverrides(profiles, recipe) {
  for (const overrides of [recipe.processOverrides, recipe.filamentOverrides]) {
    if (overrides != null && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) throw fail('Slicer overrides must be an object.', 'FDM_PROFILE_INVALID');
  }
  const requestedColour = selectedColour(recipe);
  if ((recipe.mode === 'multi_colour' || preserveFilePalette(recipe)) && recipe.filamentOverrides?.filament_colour != null) {
    throw fail('Map each file filament colour separately for a multicolour job.', 'FDM_PROFILE_INVALID');
  }
  if (requestedColour && recipe.filamentOverrides?.filament_colour != null
    && colourHex(recipe.filamentOverrides.filament_colour) !== requestedColour) {
    throw fail('The filament profile colour conflicts with the colour selected for this job.', 'FDM_PROFILE_INVALID');
  }
  const number = (value, min, max, integer = false) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n))) throw fail('A slicer profile override is outside its supported range.', 'FDM_PROFILE_INVALID');
    return String(n);
  };
  const boolean = value => {
    if (![true, false, 0, 1, '0', '1'].includes(value)) throw fail('Support and cooling overrides must be boolean.', 'FDM_PROFILE_INVALID');
    return value === true || value === 1 || value === '1' ? '1' : '0';
  };
  const processRules = { layer_height: value => number(value, 0.04, 0.6), wall_loops: value => number(value, 1, 20, true),
    enable_support: boolean, support_on_build_plate_only: boolean, support_critical_regions_only: boolean,
    support_threshold_angle: value => number(value, 1, 90, true) };
  const filamentRules = { fan_min_speed: value => number(value, 0, 100), fan_max_speed: value => number(value, 0, 100),
    overhang_fan_speed: value => number(value, 0, 100), additional_cooling_fan_speed: value => number(value, 0, 100),
    slow_down_for_layer_cooling: boolean, filament_colour: value => {
      if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw fail('Use a six-digit filament colour.', 'FDM_PROFILE_INVALID');
      return value.toUpperCase();
    } };
  for (const [overrides, rules, targets, array] of [[{ ...DEFAULT_FDM_POLICY.process, ...recipe.processOverrides }, processRules, [profiles.process], false],
    [{ ...(recipe.mode === 'multi_colour' || preserveFilePalette(recipe) ? {} : DEFAULT_FDM_POLICY.filament), ...(modelName(profiles.machine.printer_model || profiles.machine.name) === 'H2S' ? DEFAULT_FDM_POLICY.h2sCooling : {}), ...recipe.filamentOverrides,
      ...(requestedColour ? { filament_colour: requestedColour } : {}) }, filamentRules, profiles.filaments, true]]) {
    if (overrides == null) continue;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw fail('Slicer overrides must be an object.', 'FDM_PROFILE_INVALID');
    for (const [key, value] of Object.entries(overrides)) {
      if (!Object.hasOwn(rules, key)) throw fail('This slicer override is not supported.', 'FDM_PROFILE_INVALID');
      const encoded = rules[key](value);
      for (const target of targets) target[key] = array ? [encoded] : encoded;
    }
  }
  if (recipe.mode === 'multi_colour' || preserveFilePalette(recipe)) {
    const definitions = preserveFilePalette(recipe) ? recipe.filamentDefinitions : recipe.filamentRouting;
    if (profiles.filaments.length !== definitions?.length) throw fail('Supply one trusted profile for every file filament.', 'FDM_MAPPING_REQUIRED');
    for (let index = 0; index < profiles.filaments.length; index++) {
      const route = definitions.find(entry => entry.filamentIndex === index + 1);
      if (!route || !preserveFilePalette(recipe) && !colourHex(route.colourHex)) throw fail('Map every file filament colour explicitly.', 'FDM_MAPPING_REQUIRED');
      if (colourHex(route.colourHex)) profiles.filaments[index].filament_colour = [colourHex(route.colourHex)];
    }
  }
  for (const filament of profiles.filaments) if (Number(filament.fan_min_speed?.[0]) > Number(filament.fan_max_speed?.[0])) throw fail('Minimum cooling cannot exceed maximum cooling.', 'FDM_PROFILE_INVALID');
  return profiles;
}

function spacingPolicy(slicerConfig) {
  const baseline = slicerConfig.normalPartSpacingMm ?? DEFAULT_FDM_POLICY.normalPartSpacingMm;
  const multiplier = slicerConfig.partSpacingMultiplier ?? DEFAULT_FDM_POLICY.partSpacingMultiplier;
  if (!positive(baseline) || Number(baseline) > 100 || !positive(multiplier) || Number(multiplier) > 10) throw fail('Configure a valid normal part spacing and multiplier.', 'FDM_PROFILE_INVALID');
  return { baseline: Number(baseline), multiplier: Number(multiplier), minimum: Number(baseline) * Number(multiplier) };
}
function validateSpacing(inspection, policy) {
  const bounds = inspection.instanceBounds || [];
  if (bounds.length > 2000) throw fail('Too many separate instances for prepared-layout spacing checks.', 'FDM_ARCHIVE_INVALID');
  for (let i = 0; i < bounds.length; i++) for (let j = i + 1; j < bounds.length; j++) {
    const gaps = [0, 1].map(axis => Math.max(0, bounds[i][0][axis] - bounds[j][1][axis], bounds[j][0][axis] - bounds[i][1][axis]));
    if (Math.hypot(...gaps) + 1e-5 < policy.minimum) throw fail(`Prepared parts need at least ${policy.minimum} mm spacing (${policy.multiplier} times the configured ${policy.baseline} mm baseline). Their XY bounding boxes are too close; arrange this plate in Bambu Studio and save it again.`, 'FDM_PART_SPACING_REQUIRED');
  }
}

function recipeMapping(recipe) {
  return { filamentMapping: recipe.filamentMapping || null, extruderMapping: recipe.extruderMapping || null,
    filamentSlots: recipe.filamentSlots || null, mode: recipe.mode || null, sourceSha256: recipe.sourceSha256 || null,
    filamentDefinitions: recipe.filamentDefinitions || null, filamentRouting: recipe.filamentRouting || null,
    singleColourPlateConfirmed: recipe.singleColourPlateConfirmed === true, dispatchMode: recipe.dispatchMode || null,
    routingSource: recipe.routingSource || null };
}
function expectedConfiguration(recipe, printer) {
  const target = modelName(printer.model || printer.printerModel);
  const model = modelName(recipe.model || recipe.printerModel)
    || (Array.isArray(recipe.compatibleModels) && recipe.compatibleModels.map(modelName).includes(target) ? target : null);
  if (!model || model !== target) throw fail('This recipe does not match the selected printer model.', 'FDM_PROFILE_MISMATCH');
  const nozzle = values(recipe.nozzleDiameters || recipe.nozzleDiameter || recipe.nozzleMm).map(Number);
  const actual = values(printer.nozzleDiameters || printer.nozzleDiameter || printer.nozzleMm).map(Number);
  if (!nozzle.length || !actual.length || [...nozzle, ...actual].some(value => !positive(value))
    || Array.from({ length: Math.max(nozzle.length, actual.length) }, (_, index) =>
      Math.abs(nozzle[index % nozzle.length] - actual[index % actual.length])).some(delta => delta > 1e-6)) {
    throw fail('The recipe nozzle size does not match the printer.', 'FDM_PROFILE_MISMATCH');
  }
  const materials = values(recipe.materials || recipe.material).map(materialName);
  const loaded = values(printer.materials || printer.material).map(materialName);
  if (!materials.length || materials.some(value => !value) || (recipe.dispatchMode !== 'printer_screen'
    && (!loaded.length || materials.some(value => !loaded.includes(value))))) {
    throw fail('The recipe material does not match the loaded printer material.', 'FDM_PROFILE_MISMATCH');
  }
  return { model, nozzle, materials, colourHex: selectedColour(recipe) };
}
function validateCompatibility(inspection, expected) {
  const candidates = [inspection.project.printer_model, ...values(inspection.project.printer_settings_id),
    inspection.slice.printer_model_id, inspection.headers.printer_model].filter(Boolean);
  const models = candidates.map(modelName).filter(Boolean);
  if (!models.length || models.some(model => model !== expected.model)) throw fail('The file printer profile does not match the recipe.', 'FDM_PROFILE_MISMATCH');
  const nozzleEvidence = [values(inspection.project.nozzle_diameter),
    String(inspection.slice.nozzle_diameters || '').split(/[;, ]+/).filter(Boolean),
    String(inspection.headers.nozzle_diameter || '').split(/[;, ]+/).filter(Boolean)].filter(list => list.length);
  if (!nozzleEvidence.length || nozzleEvidence.some(nozzles => nozzles.some((value, i) => !positive(value)
    || Math.abs(Number(value) - expected.nozzle[i % expected.nozzle.length]) > 1e-6))) throw fail('The file nozzle profile does not match the recipe.', 'FDM_PROFILE_MISMATCH');
  const materials = inspection.sliceMaterials.length ? inspection.sliceMaterials.map(item => materialName(item.type))
    : values(inspection.project.filament_type).map(materialName);
  const headerMaterials = String(inspection.headers.filament_type || '').split(/[;,]+/).filter(Boolean).map(materialName);
  if (!materials.length || [...materials, ...headerMaterials].some(material => !expected.materials.includes(material))) throw fail('The file filament profile does not match the recipe.', 'FDM_PROFILE_MISMATCH');
  return filamentMetadata(inspection).filamentCount;
}
function validateFdmPreparedArchive(inspection, recipe) {
  if (!inspection.hasGcode) throw fail('This file does not contain sliced G-code.', 'FDM_PREPARED_FILE_REQUIRED');
  const models = recipe.compatibleModels || [recipe.model];
  if (models.length !== 1 || !models[0]) throw fail('Choose one printer type before finding a prepared file.', 'FDM_PROFILE_MISMATCH');
  return validateCompatibility(inspection, expectedConfiguration(recipe, {
    model: models[0], nozzleMm: recipe.nozzleMm || recipe.nozzleDiameter,
    nozzleDiameters: recipe.nozzleDiameters, material: recipe.material, materials: recipe.materials,
  }));
}
function filamentMetadata(inspection) {
  const projectMaterials = values(inspection.project.filament_type).map(materialName);
  const headerMaterials = String(inspection.headers.filament_type || '').split(/[;,]+/).filter(Boolean).map(materialName);
  const ids = inspection.sliceMaterials.map(item => Number(item.id));
  const provenIds = ids.length && ids.every(id => Number.isSafeInteger(id) && id >= 1 && id <= 16);
  const filamentCount = Math.max(projectMaterials.length, values(inspection.project.filament_settings_id).length, values(inspection.project.filament_colour).length,
    headerMaterials.length, provenIds ? Math.max(...ids) : inspection.sliceMaterials.length);
  if (!Number.isSafeInteger(filamentCount) || filamentCount < 1 || filamentCount > 16) throw fail('The file filament count is missing or unsupported.', 'FDM_MAPPING_REQUIRED');
  const headerColours = String(inspection.headers.filament_colour || '').split(/[;,]+/).filter(Boolean);
  const colours = (values(inspection.project.filament_colour).length ? values(inspection.project.filament_colour)
    : headerColours.length ? headerColours : provenIds ? Array.from({ length: filamentCount }, (_, index) =>
      inspection.sliceMaterials.find(item => Number(item.id) === index + 1)?.color) : []).map(colourHex);
  const declaredMaterials = projectMaterials.length ? projectMaterials : headerMaterials;
  const allFilamentsSingleColourPla = colours.length === filamentCount && Boolean(colours[0]) && colours.every(colour => colour === colours[0])
    && declaredMaterials.length === filamentCount && declaredMaterials.every(material => material === 'PLA');
  const allFilamentsBlackPla = allFilamentsSingleColourPla && colours[0] === '#000000';
  const nativeIds = inspection.unslicedUsedFilamentIndices;
  const provenNative = !inspection.hasGcode && Array.isArray(nativeIds) && nativeIds.length > 0
    && nativeIds.every(id => Number.isSafeInteger(id) && id >= 1 && id <= filamentCount);
  return { filamentCount, usedFilamentIndices: inspection.hasGcode && provenIds ? [...new Set(ids)].sort((a, b) => a - b)
    : provenNative ? [...new Set(nativeIds)].sort((a, b) => a - b) : null,
    filamentColours: colours.length === filamentCount ? colours : null, allFilamentsSingleColourPla, allFilamentsBlackPla };
}
function getFdmFilamentDefinitions(inspection) {
  const metadata = filamentMetadata(inspection);
  const projectMaterials = values(inspection.project.filament_type).map(materialName);
  const headerMaterials = String(inspection.headers.filament_type || '').split(/[;,]+/).filter(Boolean).map(materialName);
  const extruders = String(inspection.slice.filament_maps || '').split(/[;, ]+/).filter(Boolean).map(Number);
  return Array.from({ length: metadata.filamentCount }, (_, index) => {
    const sliced = inspection.sliceMaterials.find(entry => Number(entry.id) === index + 1);
    const material = projectMaterials[index] || headerMaterials[index] || (sliced?.type ? materialName(sliced.type) : null);
    const extruder = extruders.length === metadata.filamentCount && [1, 2].includes(extruders[index]) ? extruders[index] - 1 : null;
    return { filamentIndex: index + 1, material, colourHex: metadata.filamentColours?.[index] || colourHex(sliced?.color),
      used: metadata.usedFilamentIndices ? metadata.usedFilamentIndices.includes(index + 1) : null,
      ...(extruder != null ? { extruder } : {}) };
  });
}
function isFdmFilamentUsageCompatible(expectedUsed, actualUsed) {
  return expectedUsed === actualUsed || expectedUsed === null && typeof actualUsed === 'boolean';
}
function validateFileRouting(recipe, inspection, inputSha256) {
  const printerScreen = recipe.dispatchMode === 'printer_screen';
  if (recipe.sourceSha256 != null && String(recipe.sourceSha256).toLowerCase() !== inputSha256) {
    throw fail('The source file changed after inspection. Read its file and review the mapping again.', 'FDM_SOURCE_CHANGED');
  }
  if (recipe.mode == null && !printerScreen) return;
  if (!printerScreen && !['single_colour', 'multi_colour'].includes(recipe.mode)) throw fail('Choose single-colour or multicolour routing.', 'FDM_MAPPING_REQUIRED');
  if (!/^[a-f0-9]{64}$/i.test(recipe.sourceSha256 || '') || recipe.sourceSha256.toLowerCase() !== inputSha256) {
    throw fail('The source file changed after filament inspection. Read its filaments and review the mapping again.', 'FDM_SOURCE_CHANGED');
  }
  const definitions = getFdmFilamentDefinitions(inspection), declared = recipe.filamentDefinitions;
  if (!Array.isArray(declared) || declared.length !== definitions.length || definitions.some((actual, index) => {
    const expected = declared[index];
    return !expected || expected.filamentIndex !== actual.filamentIndex || expected.material !== actual.material
      || (expected.colourHex || null) !== actual.colourHex || !isFdmFilamentUsageCompatible(expected.used, actual.used)
      || (expected.extruder ?? null) !== (actual.extruder ?? null);
  })) throw fail('The inspected file filament definitions changed. Review every file filament again.', 'FDM_SOURCE_CHANGED');
  if (definitions.some(entry => entry.material !== 'PLA')) throw fail('Every declared file filament must be verified PLA for this workflow.', 'FDM_MAPPING_REQUIRED');
  if (printerScreen) return;
  const slots = recipe.filamentSlots;
  const oneFeed = recipe.mode === 'single_colour' && slots?.length === 1;
  if (!Array.isArray(slots) || (!oneFeed && slots.length !== definitions.length) || slots.some(slot =>
    !Number.isSafeInteger(slot?.amsId) || slot.amsId < 0 || slot.amsId > 255 || !Number.isSafeInteger(slot?.slotId)
    || slot.slotId < 0 || slot.slotId > 3 || slot.amsId >= 128 && slot.slotId !== 0)) {
    throw fail('Map every declared file filament to an explicit feed.', 'FDM_MAPPING_REQUIRED');
  }
  if (recipe.mode === 'single_colour') {
    if (!singleColourApproved(recipe, declared) || slots.some(slot => slot.amsId !== slots[0].amsId || slot.slotId !== slots[0].slotId)) {
      throw fail('Confirm the whole plate uses one selected feed, or map each filament separately.', 'FDM_MAPPING_REQUIRED');
    }
    if (!(trustedFeedRouting(recipe) ? colourHex(recipe.colourHex) : selectedColour(recipe))) throw fail('Choose the verified whole-plate filament colour.', 'FDM_COLOUR_REQUIRED');
    return;
  }
  const routing = recipe.filamentRouting;
  if (!Array.isArray(routing) || routing.length !== definitions.length || new Set(routing.map(entry => entry?.filamentIndex)).size !== definitions.length
    || definitions.some((definition, index) => {
      const route = routing.find(entry => entry?.filamentIndex === definition.filamentIndex);
      return !route || route.material !== definition.material || !/^#[0-9a-f]{6}$/i.test(route.colourHex || '')
        || route.amsId !== slots[index].amsId || route.slotId !== slots[index].slotId;
    })) throw fail('Map every declared file filament material, colour and feed explicitly.', 'FDM_MAPPING_REQUIRED');
}
function validatePreparedRouting(recipe, before, after) {
  const printerScreen = recipe.dispatchMode === 'printer_screen';
  const original = getFdmFilamentDefinitions(before), prepared = getFdmFilamentDefinitions(after);
  const knownUsage = original.every(entry => typeof entry.used === 'boolean') && original.some(entry => entry.used);
  if (knownUsage && (prepared.length !== original.length || prepared.some((entry, index) => entry.used !== original[index].used))) {
    throw fail('The sliced plate does not confirm the reviewed used filament IDs. Review its material assignments in Bambu Studio.', 'FDM_MAPPING_CHANGED');
  }
  if (recipe.mode == null && !printerScreen) return;
  if (prepared.length !== original.length || prepared.some(entry => entry.material !== 'PLA')) {
    throw fail('The slicer changed the declared file filament IDs or materials. Review the prepared file.', 'FDM_MAPPING_CHANGED');
  }
  const expected = preserveFilePalette(recipe) ? original.map(entry => entry.colourHex) : recipe.mode === 'multi_colour'
    ? prepared.map(entry => colourHex(recipe.filamentRouting.find(route => route.filamentIndex === entry.filamentIndex)?.colourHex))
    : prepared.map(() => selectedColour(recipe));
  if (prepared.some((entry, index) => expected[index] && entry.colourHex !== expected[index])) {
    throw fail('The prepared file does not preserve the reviewed per-filament colours. Review it in Bambu Studio.', 'FDM_MAPPING_CHANGED');
  }
  if ((recipe.mode === 'multi_colour' || preserveFilePalette(recipe)) && before.filamentAssignmentFingerprint
    && before.filamentAssignmentFingerprint !== after.filamentAssignmentFingerprint) {
    throw fail('The slicer changed the saved part or painted filament assignments. Review the prepared file in Bambu Studio.', 'FDM_MAPPING_CHANGED');
  }
}
function validateMapping(recipe, expected, filamentCount, inspection) {
  if (expected.model !== 'H2D') return;
  const actual = inspection ? String(inspection.slice.filament_maps || '').split(/[;, ]+/).filter(Boolean).map(Number) : null;
  const checkFile = requested => {
    if (actual && (actual.length !== filamentCount || requested.some((extruder, index) => actual[index] !== extruder + 1))) throw fail('The prepared H2D file does not confirm the recipe extruder mapping. Save an explicitly mapped plate in Bambu Studio.', 'FDM_MAPPING_REQUIRED');
  };
  if (recipe.dispatchMode === 'printer_screen') {
    const requested = recipe.extruderMapping || recipe.filamentDefinitions?.map(entry => entry.extruder);
    if (!Array.isArray(requested) || requested.length !== filamentCount || requested.some(extruder => ![0, 1].includes(extruder))) {
      throw fail('Preserve an explicit saved H2D extruder mapping for every file filament.', 'FDM_MAPPING_REQUIRED');
    }
    checkFile(requested); return;
  }
  if (Array.isArray(recipe.extruderMapping) && Array.isArray(recipe.filamentSlots)) {
    if (recipe.extruderMapping.length !== filamentCount || recipe.filamentSlots.length !== filamentCount
      || recipe.extruderMapping.some(extruder => ![0, 1].includes(extruder))
      || recipe.filamentSlots.some(slot => !Number.isSafeInteger(slot?.amsId) || slot.amsId < 0 || slot.amsId > 255
        || !Number.isSafeInteger(slot?.slotId) || slot.slotId < 0 || slot.slotId > 255)) {
      throw fail('H2D recipes need an explicit extruder and filament-slot mapping for every filament.', 'FDM_MAPPING_REQUIRED');
    }
    checkFile(recipe.extruderMapping); return;
  }
  const mapping = recipe.filamentMapping;
  if (!Array.isArray(mapping) || mapping.length !== filamentCount
    || new Set(mapping.map(value => value.filamentIndex)).size !== filamentCount
    || mapping.some((value, index) => !Number.isSafeInteger(value.filamentIndex) || value.filamentIndex < 1 || value.filamentIndex > filamentCount
      || ![0, 1].includes(value.extruder) || !Number.isSafeInteger(value.amsSlot) || value.amsSlot < -1
      || (value.nozzleDiameter != null && Math.abs(Number(value.nozzleDiameter) - expected.nozzle[value.extruder % expected.nozzle.length]) > 1e-6))) {
    throw fail('H2D recipes need an explicit extruder and AMS/external-spool mapping for every filament.', 'FDM_MAPPING_REQUIRED');
  }
  checkFile(Array.from({ length: filamentCount }, (_, index) => mapping.find(value => value.filamentIndex === index + 1).extruder));
}
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function prepareFdmFile({ inputPath, outputPath, recipe = {}, printer = {}, slicerConfig = {}, run = runProcess }) {
  const input = absolute(inputPath, 'Input file'), output = absolute(outputPath, 'Output file');
  if (!/\.3mf$/i.test(input) || !/\.gcode\.3mf$/i.test(output)) throw fail('Use a prepared 3MF input and a .gcode.3mf output.');
  const plateIndex = Number(recipe.plateIndex), quantityPerPlate = Number(recipe.quantityPerPlate);
  if (!Number.isSafeInteger(plateIndex) || plateIndex < 1 || !Number.isSafeInteger(quantityPerPlate) || quantityPerPlate < 1 || quantityPerPlate > 10000) throw fail('Set the plate number and quantity per prepared plate.');
  const expected = expectedConfiguration(recipe, printer);
  const inspectionOptions = { plateIndex, pythonExecutable: slicerConfig.pythonExecutable || 'python3', limits: slicerConfig.archiveLimits || {} };
  const before = await inspectFdmArchive(input, inspectionOptions);
  const layoutMode = recipe.layoutMode || 'saved_plate';
  if (!['saved_plate', 'repeat_oriented'].includes(layoutMode)) throw fail('Choose a saved plate or copies of one oriented unit.', 'FDM_LAYOUT_INVALID');
  if (layoutMode === 'repeat_oriented' && (plateIndex !== 1 || before.hasGcode || before.instanceCount !== 1)) {
    throw fail('Automatic copies need one oriented finished unit on plate 1 of an unsliced 3MF.', 'FDM_LAYOUT_SOURCE_INVALID');
  }
  if (layoutMode === 'repeat_oriented' && filamentMetadata(before).filamentCount !== 1) {
    throw fail('Automatic copies currently need a single-filament source. Use a saved plate for multicolour layouts with a purge tower.', 'FDM_LAYOUT_FILAMENT_UNSUPPORTED');
  }
  const spacing = spacingPolicy(slicerConfig);
  if (before.instanceCount) validateSpacing(before, spacing);
  const inputSha256 = await hashFile(input);
  validateFileRouting(recipe, before, inputSha256);
  if (before.hasGcode) {
    const filamentCount = validateCompatibility(before, expected); validateMapping(recipe, expected, filamentCount, before);
    if (input !== output) {
      fs.mkdirSync(path.dirname(output), { recursive: true });
      const temporary = `${output}-${crypto.randomUUID()}.tmp`;
      try { fs.copyFileSync(input, temporary, fs.constants.COPYFILE_EXCL); fs.renameSync(temporary, output); }
      finally { fs.rmSync(temporary, { force: true }); }
    }
    return { filePath: output, sha256: inputSha256, sourceSha256: inputSha256, platePath: before.platePath, quantityPerPlate,
      filamentDefinitions: getFdmFilamentDefinitions(before),
      ...filamentMetadata(before),
      profileFingerprint: sha(JSON.stringify(stable({ version: VERSION, inputSha256, expected, plateIndex,
        quantityPerPlate, mapping: recipeMapping(recipe), spacing, source: 'prepared-gcode' }))) };
  }
  const references = recipe.profiles || {};
  const workshop = WORKSHOP_PROFILES[expected.model];
  const reference = (value, type) => {
    if (value !== '@workshop-default' && !(type === 'machine' && !value)) return value;
    if (expected.nozzle.some(nozzle => Math.abs(nozzle - 0.4) > 1e-6) || expected.materials.some(material => material !== 'PLA')) throw fail('The workshop defaults require a 0.4 mm nozzle and PLA Basic. Select explicit trusted profiles for another configuration.', 'FDM_PROFILE_MISMATCH');
    return workshop[type];
  };
  let filamentReferences = recipe.filamentProfilePaths || references.filaments || (recipe.filamentProfile ? [recipe.filamentProfile] : slicerConfig.filamentProfiles);
  // Bambu projects can retain several filament IDs even when every part will
  // use one explicitly selected PLA colour. Keep a complete profile entry for
  // each declared ID. Inspected PLA-only jobs can repeat one trusted profile;
  // their individual colours and physical/extruder mappings remain explicit.
  if (Array.isArray(filamentReferences) && filamentReferences.length === 1
    && (filamentReferences[0] === '@workshop-default' || recipe.mode != null || recipe.dispatchMode === 'printer_screen')) {
    filamentReferences = Array(filamentMetadata(before).filamentCount).fill(filamentReferences[0]);
  }
  const profiles = applyProfileOverrides(resolveSlicerProfiles({ profileRoot: slicerConfig.profileRoot,
    machine: reference(recipe.machineProfilePath || references.machine || slicerConfig.machineProfile, 'machine'),
    process: reference(recipe.processProfilePath || references.process || recipe.processProfile || slicerConfig.processProfile, 'process'),
    filaments: Array.isArray(filamentReferences) ? filamentReferences.map(value => reference(value, 'filament')) : filamentReferences }), recipe);
  if (modelName(profiles.machine.printer_model || profiles.machine.name) !== expected.model
    || values(profiles.machine.nozzle_diameter).some((value, index) => !positive(value) || Math.abs(Number(value) - expected.nozzle[index % expected.nozzle.length]) > 1e-6)
    || !values(profiles.machine.nozzle_diameter).length) throw fail('The machine profile does not match the selected printer and nozzle.', 'FDM_PROFILE_MISMATCH');
  for (const profile of [profiles.process, ...profiles.filaments]) {
    if (values(profile.compatible_printers).length && !values(profile.compatible_printers).includes(profiles.machine.name)) throw fail('A selected process or filament profile is incompatible with the machine.', 'FDM_PROFILE_MISMATCH');
  }
  if (profiles.filaments.some(profile => !values(profile.filament_type).length
    || values(profile.filament_type).some(material => !expected.materials.includes(materialName(material))))) throw fail('The filament profiles do not match the recipe material.', 'FDM_PROFILE_MISMATCH');
  validateMapping(recipe, expected, profiles.filaments.length);
  const executable = absolute(slicerConfig.executable, 'Bambu Studio executable');
  if (typeof slicerConfig.cliVersion !== 'string' || !slicerConfig.cliVersion.trim()) throw fail('Configure and verify the installed Bambu Studio CLI version.', 'FDM_SLICER_UNAVAILABLE', 503);
  if (slicerConfig.cliSupportsDataDir !== true) throw fail('Native slicing needs a verified CLI with isolated --datadir support. Prepared .gcode.3mf files can still be used.', 'FDM_SLICER_ISOLATION_REQUIRED', 503);
  const profileFingerprint = sha(JSON.stringify(stable({ version: VERSION, inputSha256,
    executableSha256: await hashFile(executable), cliVersion: slicerConfig.cliVersion,
    profiles, expected, plateIndex, quantityPerPlate, layoutMode, mapping: recipeMapping(recipe), spacing,
    poseFingerprint: before.poseFingerprint })));
  const cachePath = `${output}.fdm-cache.json`;
  if (input === output) throw fail('Slicing must not replace the original prepared 3MF.');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const working = fs.mkdtempSync(path.join(path.dirname(output), '.fdm-slice-'));
  try {
    let sliceInput = input, preparedBefore = before;
    if (layoutMode === 'repeat_oriented') {
      sliceInput = path.join(working, 'arranged.3mf');
      await layoutOrientedFdmPlate({ inputPath: input, outputPath: sliceInput, quantity: quantityPerPlate,
        inspection: before, machineProfile: profiles.machine, spacingMm: spacing.minimum,
        pythonExecutable: inspectionOptions.pythonExecutable });
      preparedBefore = await inspectFdmArchive(sliceInput, inspectionOptions);
      if (preparedBefore.instanceCount !== quantityPerPlate) throw fail('The arranged plate does not contain every requested copy.', 'FDM_LAYOUT_COUNT_MISMATCH');
      validateSpacing(preparedBefore, spacing);
    }
    try {
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (cache.version === VERSION && cache.profileFingerprint === profileFingerprint
        && cache.sha256 === await hashFile(output)) {
        const cached = await inspectFdmArchive(output, inspectionOptions);
        validateMapping(recipe, expected, validateCompatibility(cached, expected), cached);
        validatePreparedRouting(recipe, preparedBefore, cached);
        if (cached.hasGcode && await posesPreserved(preparedBefore, cached, sliceInput, output, inspectionOptions)) {
          validateSpacing(cached, spacing);
          return { filePath: output, sha256: cache.sha256, sourceSha256: inputSha256, platePath: cached.platePath, quantityPerPlate, profileFingerprint,
            filamentDefinitions: getFdmFilamentDefinitions(cached),
            ...filamentMetadata(cached) };
        }
      }
    } catch (_) { /* Stale or incomplete prepared-file caches are sliced again. */ }
    const writeProfile = (name, value) => { const file = path.join(working, name); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return file; };
    const prepared = path.join(working, 'prepared.gcode.3mf');
    const dataDir = path.join(working, 'user-data'), temporaryDir = path.join(working, 'tmp');
    fs.mkdirSync(dataDir, { mode: 0o700 }); fs.mkdirSync(temporaryDir, { mode: 0o700 });
    const args = buildSlicerArgs({ inputPath: sliceInput, outputPath: prepared,
      machineProfilePath: writeProfile('machine.json', profiles.machine),
      processProfilePath: writeProfile('process.json', profiles.process),
      filamentProfilePaths: profiles.filaments.map((profile, index) => writeProfile(`filament-${index + 1}.json`, profile)), plateIndex, dataDir });
    const result = await run(executable, args, { cwd: working, shell: false,
      env: { ...process.env, TMPDIR: `${temporaryDir}${path.sep}` },
      timeoutMs: slicerConfig.timeoutMs || 10 * 60 * 1000, maxOutputBytes: 1024 * 1024 });
    if ((result?.code ?? result?.exitCode) !== 0 || result?.signal) throw fail('Bambu Studio could not slice the prepared plate. Its saved input is unchanged.', 'FDM_SLICER_FAILED', 502);
    const after = await inspectFdmArchive(prepared, inspectionOptions);
    if (!after.hasGcode) throw fail('Bambu Studio did not produce G-code for the selected plate.', 'FDM_SLICER_FAILED', 502);
    validateMapping(recipe, expected, validateCompatibility(after, expected), after);
    validatePreparedRouting(recipe, preparedBefore, after);
    if (!await posesPreserved(preparedBefore, after, sliceInput, prepared, inspectionOptions)) {
      throw fail('The slicer changed the prepared part positions, orientation or instance count. Review this recipe in Bambu Studio.', 'FDM_PREPARED_POSE_CHANGED');
    }
    validateSpacing(after, spacing);
    const sha256 = await hashFile(prepared);
    fs.renameSync(prepared, output);
    const temporary = `${cachePath}-${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: VERSION, sha256, profileFingerprint }), { mode: 0o600 });
    fs.renameSync(temporary, cachePath);
    return { filePath: output, sha256, sourceSha256: inputSha256, platePath: after.platePath, quantityPerPlate, profileFingerprint,
      filamentDefinitions: getFdmFilamentDefinitions(after),
      ...filamentMetadata(after) };
  } finally { fs.rmSync(working, { recursive: true, force: true }); }
}

module.exports = { buildSlicerArgs, prepareFdmFile, resolveSlicerProfiles, inspectFdmArchive, getFdmFilamentDefinitions,
  compareFdmPoses, validateFdmPreparedArchive, DEFAULT_FDM_POLICY, WORKSHOP_PROFILES,
  FDM_FILAMENT_USAGE_VERSION, isFdmFilamentUsageCompatible };
