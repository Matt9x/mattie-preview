# Mattie assets in Blender

The preview includes the [editable reference blockout](reference/Mattie-Phase8-reference.blend) and five finished GLB models in [public/models](../public/models/). The blockout records bounds, pivots, and shader planes. The finished models include baked occlusion and procedural roughness textures.

Open the blockout in Blender to inspect the `Mattie_Ref_<prop>` collections. The [asset contract](../docs/blender-asset-contract.md) describes object names, bounds, UVs, and export requirements for independently authored replacements. The preview ships the finished models and blockout. The internal authoring tools are outside its source distribution.

Run `npm run assets:validate` from the repository root to validate the models. See the [asset license](../ASSET_LICENSE.md) for redistribution terms.
