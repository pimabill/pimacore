---
"@pimacore/manufacturing": minor
"pimacore": minor
---

New `@pimacore/manufacturing` module: multi-level bills of materials. `manufacturing.createBom` adds a version of an item's recipe, with components in any of their units and a scrap percent per line; `manufacturing.activateBom` makes it the item's one active version. A version that would contain itself at any depth is refused with `BOM_CYCLE`. `manufacturing.explodeBom` returns the raw components a quantity needs in base units, with sub-assemblies expanded and scrap applied. The umbrella package exports `manufacturing` and `BOM_CYCLE`. Run `erp.migrate()` after adding the module.
