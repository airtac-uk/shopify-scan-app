# AIRTAC + Formlabs: connected SLS production

Four portrait diagrams, designed as a consistent LinkedIn carousel.

- **AIRTAC-Formlabs-architecture-carousel.pdf** — the complete four-page document, with vector artwork and selectable text.
- **01–04 .png files** — individual 2160 × 2700 images, in a 4:5 aspect ratio.
- **01–04 .svg files** — editable vector originals.
- **carousel-preview.png** — a contact sheet of all four panels.
- **linkedin-caption.txt** — suggested post copy.
- **carousel.html** — the printable source layout.

The diagrams show the deployed workflow at commit `3a11058` on 14 December 2026. They describe the system, rather than a particular production order or build. No credentials, internal hostnames, customer information or production order details are included.

## Panels

1. **The architecture:** orders, catalogue and models connect to the AIRTAC app; a separate private Render worker runs Formlabs PreFormServer and stores build files.
2. **The preparation gate:** STL/3MF need saved orientation; FORM retains embedded orientation. Quantities and sheet flags determine automatic and manual workflows.
3. **Native packing:** PreForm packs CAGE batches with a requested 1.5 mm minimum internal spacing, creates labelled cages, then packs whole cages and ordinary parts with 4 mm spacing and 5 mm wall clearance. The cage illustration is schematic.
4. **The operator loop:** held builds can be topped up; operators review and release them. One FORM project contains all build scenes. Release does not command a printer to start.

## Technical references

The architecture and workflow were checked against the repository's [worker architecture documentation](../../deploy/preform-worker/README.md), [caging implementation](../../backend/preformCaging.js), [native validation](../../backend/preformNativeValidation.js) and [build service](../../backend/preformBuildService.js).

Formlabs documents its native packing and caging operations in [Modifying Models](https://developer.formlabs.com/api-reference/modifying-models/) and its native bounds and interference checks in [Printability Checks](https://developer.formlabs.com/api-reference/printability-checks/). The packing API's spacing is a minimum and can be constrained by the material. These diagrams celebrate the integration; they do not claim a formal partnership or measured performance gains.
