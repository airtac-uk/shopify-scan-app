'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const fail = (message, code = 'FDM_LAYOUT_INVALID') => Object.assign(new Error(message), { code, status: 422 });
const EPSILON = 0.0001;
const MAX_QUANTITY = 1000;

function point(value) {
  if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) return value;
  if (typeof value !== 'string') throw fail('The trusted printer profile has an invalid bed polygon.');
  const match = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+))x(-?(?:\d+(?:\.\d*)?|\.\d+))\s*$/i.exec(value);
  if (!match) throw fail('The trusted printer profile has an invalid bed polygon.');
  return [Number(match[1]), Number(match[2])];
}

function polygon(values) {
  if (!Array.isArray(values) || values.length < 3 || values.length > 1000) throw fail('The trusted printer profile has an invalid bed polygon.');
  const result = values.map(point);
  if (result.some(p => p.some(n => !Number.isFinite(n) || Math.abs(n) > 1000000))) throw fail('The trusted printer profile has an invalid bed polygon.');
  if (result.length > 3 && result[0].every((n, i) => n === result.at(-1)[i])) result.pop();
  return result;
}

function extent(points) {
  return { minX: Math.min(...points.map(p => p[0])), minY: Math.min(...points.map(p => p[1])),
    maxX: Math.max(...points.map(p => p[0])), maxY: Math.max(...points.map(p => p[1])) };
}

function bedBounds(machineProfile) {
  const points = polygon(machineProfile?.printable_area);
  const box = extent(points);
  const corners = new Set(points.map(p => p.join(',')));
  if (points.length !== 4 || corners.size !== 4 || box.maxX <= box.minX || box.maxY <= box.minY
    || points.some((p, i) => p[0] !== points[(i + 1) % 4][0] && p[1] !== points[(i + 1) % 4][1])
    || points.some(p => ![box.minX, box.maxX].includes(p[0]) || ![box.minY, box.maxY].includes(p[1]))) {
    throw fail('Automatic copy layout currently requires a rectangular printer bed.', 'FDM_LAYOUT_BED_UNSUPPORTED');
  }
  const height = Number(machineProfile.printable_height);
  if (!Number.isFinite(height) || height <= 0 || height > 1000000) throw fail('The trusted printer profile has no valid printable height.');
  const excluded = machineProfile.bed_exclude_area || [];
  if (!Array.isArray(excluded)) throw fail('The trusted printer profile has invalid bed exclusions.');
  // A single polygon is the normal Bambu representation. Nested polygons are
  // accepted too; their bounding boxes deliberately reserve a little extra bed.
  const polygons = excluded.length && Array.isArray(excluded[0]) && Array.isArray(excluded[0][0])
    ? excluded : excluded.length && Array.isArray(excluded[0]) && typeof excluded[0][0] === 'string'
      ? excluded : excluded.length ? [excluded] : [];
  return { ...box, height, excluded: polygons.map(p => extent(polygon(p))) };
}

function planPositions({ quantity, inspection, machineProfile, spacingMm }) {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) throw fail(`Choose between 1 and ${MAX_QUANTITY} copies.`);
  if (inspection?.hasGcode !== false) throw fail('Automatic copies require an unsliced, oriented 3MF file.', 'FDM_LAYOUT_SOURCE_UNSUPPORTED');
  if (inspection.instanceCount !== 1 || inspection.instanceBounds?.length !== 1) {
    throw fail('Use a source plate containing one finished unit. A unit may contain multiple component meshes.', 'FDM_LAYOUT_SOURCE_UNSUPPORTED');
  }
  if (inspection.platePath !== 'Metadata/plate_1.gcode' || inspection.plateIndex != null && inspection.plateIndex !== 1) {
    throw fail('Automatic copies currently require source plate 1.', 'FDM_LAYOUT_SOURCE_UNSUPPORTED');
  }
  if (!Number.isFinite(spacingMm) || spacingMm <= 0 || spacingMm > 100) throw fail('Choose a valid distance between copies.');
  const bounds = inspection.instanceBounds[0];
  if (!Array.isArray(bounds) || bounds.length !== 2 || bounds.some(p => !Array.isArray(p) || p.length !== 3 || p.some(n => !Number.isFinite(n) || Math.abs(n) > 1000000))) {
    throw fail('The source unit has no valid inspected bounding box.');
  }
  const [low, high] = bounds, width = high[0] - low[0], depth = high[1] - low[1];
  if (width < .001 || depth < .001 || high[2] <= low[2]) throw fail('The source unit has an invalid size.');
  const bed = bedBounds(machineProfile);
  if (low[2] < -EPSILON || high[2] > bed.height + EPSILON) throw fail('The oriented unit does not fit the printer height.', 'FDM_LAYOUT_DOES_NOT_FIT');
  const columns = Math.max(0, Math.floor((bed.maxX - bed.minX - spacingMm + EPSILON) / (width + spacingMm)));
  const rows = Math.max(0, Math.floor((bed.maxY - bed.minY - spacingMm + EPSILON) / (depth + spacingMm)));
  const positions = [];
  let examined = 0;
  for (let row = 0; row < rows && positions.length < quantity; row++) {
    for (let column = 0; column < columns && positions.length < quantity; column++) {
      if (++examined > 1000000) throw fail('The requested copy layout is too dense to prepare automatically.', 'FDM_LAYOUT_DOES_NOT_FIT');
      const x = bed.minX + spacingMm + column * (width + spacingMm), y = bed.minY + spacingMm + row * (depth + spacingMm);
      const blocked = bed.excluded.some(box => x < box.maxX + spacingMm - EPSILON && x + width > box.minX - spacingMm + EPSILON
        && y < box.maxY + spacingMm - EPSILON && y + depth > box.minY - spacingMm + EPSILON);
      if (!blocked) positions.push({ x, y, dx: x - low[0], dy: y - low[1] });
    }
  }
  if (positions.length !== quantity) throw fail(`The requested ${quantity} copies do not fit this printer bed with ${spacingMm} mm spacing. Reduce the copies per plate.`, 'FDM_LAYOUT_DOES_NOT_FIT');
  return positions;
}

// Keep component resources, painting, profiles and all unrelated ZIP members
// byte-for-byte. Only build instances and their Bambu plate references change.
const REWRITE = String.raw`
import sys,json,zipfile,pathlib,stat,re,xml.etree.ElementTree as E,copy,uuid,os,shutil
c=json.load(sys.stdin); src=c['inputPath']; dst=c['outputPath']; positions=c['positions']
def local(tag): return tag.split('}')[-1]
def children(el,name): return [v for v in el if local(v.tag)==name]
def metadata(el):
 result={}
 for v in children(el,'metadata'):
  k=v.attrib.get('key',v.attrib.get('name',''))
  if k in result: raise ValueError('Duplicate source metadata')
  result[k]=v.attrib.get('value',v.text or '')
 return result
def xml(data):
 if len(data)>64*1024*1024 or b'\x00' in data or re.search(br'<!\s*(DOCTYPE|ENTITY)',data,re.I): raise ValueError('Unsafe or oversized model metadata')
 return E.fromstring(data)
def transform(value):
 vals=[float(v) for v in value.split()] if value else [1.,0.,0.,0.,1.,0.,0.,0.,1.,0.,0.,0.]
 if len(vals)!=12 or not all(__import__('math').isfinite(v) for v in vals): raise ValueError('Invalid source transform')
 return vals
def translate(value,position):
 vals=transform(value); vals[9]+=position['dx']; vals[10]+=position['dy']; return ' '.join(format(v,'.17g') for v in vals)
def replace_children_bytes(data,name,serialized):
 # Replace only this element's children, leaving resource XML and its prefixes
 # untouched. Require a unique, non-self-closing section in the validated XML.
 pattern=rb'(<(?:[A-Za-z_][\w.-]*:)?'+name.encode()+rb'\b[^>]*>)(.*?)(</(?:[A-Za-z_][\w.-]*:)?'+name.encode()+rb'\s*>)'
 matches=list(re.finditer(pattern,data,re.S))
 if len(matches)!=1: raise ValueError('Ambiguous source '+name+' section')
 m=matches[0]; return data[:m.start(2)]+serialized+data[m.end(2):]
created=False; staged=dst+'.'+str(uuid.uuid4())+'.tmp'
try:
 if pathlib.Path(src).stat().st_size>1024*1024*1024: raise ValueError('Archive is too large')
 with zipfile.ZipFile(src) as z:
  infos=z.infolist(); names={}; total=0
  if len(infos)>5000: raise ValueError('Too many archive entries')
  for entry in infos:
   n=entry.filename; mode=entry.external_attr>>16
   if not n or '\\' in n or n.startswith('/') or ':' in n or any(v in ('.','..') for v in n.split('/')) or n.lower() in names: raise ValueError('Unsafe or duplicate archive path')
   if stat.S_ISLNK(mode) or (mode and stat.S_IFMT(mode) not in (0,stat.S_IFREG,stat.S_IFDIR)) or entry.flag_bits&1: raise ValueError('Unsupported archive entry')
   total+=entry.file_size
   if entry.file_size>1024*1024*1024 or total>2*1024*1024*1024 or entry.file_size>max(entry.compress_size,1)*500: raise ValueError('Archive expansion limit exceeded')
   if re.search(r'(^|/)plate_\d+\.gcode(?:\.md5)?$',n,re.I): raise ValueError('A sliced source cannot be copied automatically')
   names[n.lower()]=entry
  def read_xml_entry(entry):
   if entry.file_size>64*1024*1024: raise ValueError('Oversized model metadata')
   data=z.read(entry); return data,xml(data)
  for name,entry in names.items():
   if name.endswith('.rels') and any(v.attrib.get('TargetMode','').lower()=='external' for v in read_xml_entry(entry)[1].iter()): raise ValueError('External archive relationships are not supported')
  if '3d/3dmodel.model' not in names or 'metadata/model_settings.config' not in names: raise ValueError('Use a Bambu project with explicit plate and instance metadata')
  if 'metadata/slice_info.config' in names:
   slice_root=read_xml_entry(names['metadata/slice_info.config'])[1]
   slice_plates=[v for v in slice_root.iter() if local(v.tag)=='plate']
   if len(slice_plates)>1 or any(metadata(v).get('index',metadata(v).get('plater_id'))!='1' for v in slice_plates): raise ValueError('Source slice metadata refers to multiple or unsupported plates')
  original,root=read_xml_entry(names['3d/3dmodel.model'])
  if local(root.tag)!='model' or root.attrib.get('unit','millimeter')!='millimeter': raise ValueError('Only millimetre 3MF models are supported')
  builds=children(root,'build')
  if len(builds)!=1 or len(builds[0])!=1 or local(builds[0][0].tag)!='item': raise ValueError('The source must contain exactly one build instance')
  item=builds[0][0]; oid=item.attrib.get('objectid')
  if not oid or item.attrib.get('printable','1')!='1': raise ValueError('The source unit must be printable')
  # Preserve every namespace prefix when serializing only the new item nodes.
  for _,pair in E.iterparse(__import__('io').BytesIO(original),events=('start-ns',)):
   try: E.register_namespace(*pair)
   except ValueError: pass
  items=[]
  for i,pos in enumerate(positions):
   node=copy.deepcopy(item); node.attrib['transform']=translate(item.attrib.get('transform'),pos)
   for key in list(node.attrib):
    if local(key).lower()=='uuid': node.attrib[key]=str(uuid.uuid4())
   items.append(E.tostring(node,encoding='utf-8'))
  updated=replace_children_bytes(original,'build',b''.join(items)); xml(updated)
  config_bytes,config=read_xml_entry(names['metadata/model_settings.config'])
  plates=[v for v in config.iter() if local(v.tag)=='plate']
  if len(plates)!=1 or metadata(plates[0]).get('plater_id',metadata(plates[0]).get('index'))!='1': raise ValueError('Automatic copies require exactly one source plate numbered 1')
  plate=plates[0]; instances=children(plate,'model_instance')
  if len(instances)!=1: raise ValueError('The source plate must reference exactly one unit')
  source_instance=instances[0]; md=metadata(source_instance)
  if md.get('object_id')!=oid or md.get('instance_id')!='0': raise ValueError('Source plate references do not match its build instance')
  if set(md)-{'object_id','instance_id','identify_id'}: raise ValueError('Unsupported source instance metadata')
  if 'identify_id' in md and not re.fullmatch(r'\d+',md['identify_id']): raise ValueError('Invalid source identify ID')
  if 'identify_id' in md and int(md['identify_id'])>2147483647-len(positions): raise ValueError('Source identify ID is too large')
  plate.remove(source_instance)
  for i in range(len(positions)):
   instance=copy.deepcopy(source_instance)
   for field in children(instance,'metadata'):
    key=field.attrib.get('key',field.attrib.get('name',''))
    if key=='instance_id': field.attrib['value']=str(i)
    if key=='identify_id': field.attrib['value']=str(int(md['identify_id'])+i)
   plate.append(instance)
  assembles=children(config,'assemble')
  if len(assembles)>1: raise ValueError('Ambiguous assembly metadata')
  if assembles:
   assembly=assembles[0]; source=children(assembly,'assemble_item')
   if len(assembly)!=1 or len(source)!=1 or source[0].attrib.get('object_id')!=oid or source[0].attrib.get('instance_id')!='0': raise ValueError('Ambiguous source assembly references')
   template=source[0]; assembly.remove(template)
   for i,pos in enumerate(positions):
    node=copy.deepcopy(template); node.attrib['instance_id']=str(i)
    if 'transform' in node.attrib: node.attrib['transform']=translate(node.attrib['transform'],pos)
    assembly.append(node)
  config_output=E.tostring(config,encoding='utf-8',xml_declaration=True)
  descriptor=os.open(staged,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600); created=True
  with os.fdopen(descriptor,'wb') as target,zipfile.ZipFile(target,'w') as out:
   for entry in infos:
    name=entry.filename.lower()
    if name=='3d/3dmodel.model': out.writestr(entry,updated)
    elif name=='metadata/model_settings.config': out.writestr(entry,config_output)
    else:
     with z.open(entry) as reader,out.open(entry,'w',force_zip64=True) as writer: shutil.copyfileobj(reader,writer,1024*1024)
  # Publish a complete archive without replacing an existing destination.
  os.link(staged,dst); os.unlink(staged); created=False
 print(json.dumps({'instanceCount':len(positions)}))
except Exception as error:
 if created:
  try: os.unlink(staged)
  except OSError: pass
 print(json.dumps({'error':str(error)})); sys.exit(1)
`;

function rewrite(input, pythonExecutable) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable, ['-I', '-c', REWRITE], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', bytes = 0, stopped = false;
    const finish = error => { if (!stopped) { stopped = true; clearTimeout(timer); child.kill('SIGKILL'); reject(error); } };
    const timer = setTimeout(() => finish(fail('Preparing the copy layout timed out.', 'FDM_LAYOUT_TIMEOUT')), 30000);
    child.on('error', () => finish(fail('The offline layout tool is unavailable.', 'FDM_LAYOUT_UNAVAILABLE')));
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 65536) return finish(fail('The offline layout tool returned too much output.'));
      if (stream === child.stdout) output += chunk.toString('utf8');
    });
    child.on('close', code => {
      if (stopped) return;
      stopped = true; clearTimeout(timer);
      let result;
      try { result = JSON.parse(output); } catch { return reject(fail('The copy layout could not be prepared.')); }
      if (code !== 0 || result.error) return reject(fail(result.error || 'The copy layout could not be prepared.', 'FDM_LAYOUT_SOURCE_UNSUPPORTED'));
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

async function layoutOrientedFdmPlate({ inputPath, outputPath, quantity, inspection, machineProfile, spacingMm, pythonExecutable = 'python3' }) {
  for (const value of [inputPath, outputPath, pythonExecutable]) if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) throw fail('Valid source, destination and offline tool paths are required.');
  inputPath = path.resolve(inputPath); outputPath = path.resolve(outputPath);
  if (inputPath === outputPath || fs.existsSync(outputPath)) throw fail('Copy layout needs a new output file; the source is never overwritten.');
  const positions = planPositions({ quantity, inspection, machineProfile, spacingMm });
  await rewrite({ inputPath, outputPath, positions }, pythonExecutable);
  return { filePath: outputPath, instanceCount: quantity, quantity, positions, spacingMm };
}

module.exports = { layoutOrientedFdmPlate };
