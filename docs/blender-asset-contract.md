# Mattie Blender asset contract

Use [assetContract.json](../src/scene/assets/assetContract.json) to look up exact bounds, desk placement, node positions, orientation and budgets. The reference bounds come from the assembled Phase 7 meshes at rest, including feet and protruding knobs. Blender templates include simplified shapes and an exact bounds guide for each prop.

## Placement

All coordinates below are in meters in the R3F desk frame. The GLB itself uses prop-local coordinates. Its root is at the desk contact plane, Y = 0, facing +Z with unit scale. The exported mesh remains right-handed and Y-up. Blender works Z-up. Keep each prop together and preserve its placement root when exporting to glTF.

| Prop | Local size X × Y × Z | Desk position X, Y, Z | Desk Y rotation | Triangles | File size |
| --- | --- | --- | --- | ---: | ---: |
| Mattie terminal | 2.450010 × 1.692676 × 1.250536 | −0.70, 0, −0.08 | −0.075 rad | 25,000 | 4 MB |
| Tactile deck | 2.380010 × 0.465821 × 1.265990 | 1.64, 0, 1.02 | −0.09 rad | 20,000 | 3 MB |
| Cantilever lamp | 1.882261 × 2.429056 × 0.836000 | −2.83, 0, −1.10 | 0 | 15,000 | 2.5 MB |
| Flip clock | 1.537005 × 0.708247 × 0.618862 | 2.46, 0, −1.09 | −0.15 rad | 12,000 | 2 MB |
| Blinds wall | 4.600000 × 2.580000 × 0.310000 | 3.795, 0, 0 | −π/2 | 12,000 | 2.5 MB |

File budgets are decimal MB. Bounds are asymmetric on some props. Use the exact bounds guide to preserve the model’s origin instead of centering it after sculpting.

The blinds-wall row describes the right-hand window module. With the `Wall_Rear_Return` group present, the GLB replaces both plaster walls and its full bounds are **4.600 × 2.580 × 7.816 m**. The right-hand module can still be used with the procedural rear panel.

## Interactive nodes

Use these exact names in the exported default scene. Keep each role’s object origin where the generated reference puts it. The renderer supplies display content, lighting, and interaction.

| Prop | Required names | Pivot and surface rules |
| --- | --- | --- |
| Terminal | `Terminal_Chassis`, `Terminal_OLED_Screen`, `Terminal_SlotLED_01` through `Terminal_SlotLED_04` | Use one planar quad for the OLED, with an upright unit UV rectangle. Retain four separate lens meshes. Optional detail nodes are `Terminal_RubberFeet`, `Terminal_Vents`, and `Terminal_Badge`. |
| Deck | `Deck_Base`, `Deck_Key_Approve`, `Deck_Key_Pause`, `Deck_Key_Abort`, `Deck_Dial_Knob`, `Deck_LightPipe_01` through `Deck_LightPipe_04` | Place each keycap pivot at its base for local −Y travel. Keep the knob's local Y through its shaft and each light pipe separate. |
| Lamp | `Lamp_Base`, `Lamp_Arm`, `Lamp_Shade`, `Lamp_Bulb_Emitter` | Place the emitter origin at the center of the downward diffuser. The spotlight follows that origin. |
| Clock | `Clock_Chassis`, `Clock_Face_Anchor` | Keep the face anchor empty. Its XY plane is the live display surface and its +Z axis faces out. |
| Wall | `Wall_Shell`, `Window_Frame`, `Window_Glass_Rain`, `Blinds_Slats_Pivot` | Keep the rain plane behind the slats. Give each slat its own hinge origin and local X along its length, then make the slat or its hinge a direct child of the pivot group. Put the ladder cords outside the pivot group. The optional `Window_Glazing` plane sits just behind the rain quad. Both planes pass the sun shadow rays. |

Textured surfaces need UV0. Keep the generated OLED and rain-quad UVs when shaping the surrounding chassis and frame. Those UVs compensate for Blender’s glTF V-axis conversion so the raw shader receives V increasing upward in Three.js. Ordinary image textures use the usual Blender UV workflow.

## Bake and export

1. **Inspect the reference.** Open the [included reference scene](../blender/README.md) for dimensions, pivots, and shader planes. Use the contract to align independently authored meshes.
2. **Sculpt and bake.** Use bevels on hard edges, and add small fasteners where the model has real joints. Match the anodized metal across the desk with **`#D2CEC6`** sRGB, metalness **0.64**, and brushed roughness around **0.32**. The Approve, Pause, and Abort keycaps use roughness **0.44**, **0.46**, and **0.48**. Use Signal Orange **`#FF4F00`** for the approval cap. For baked AO, use Cycles **Ambient Occlusion** with an image set to Non-Color. Bake using the non-overlapping second UV map `UVMap_AO`, then restore the primary texture UV as the first channel. Export the AO image through the glTF material occlusion input so it references `TEXCOORD_1`. The manifest uses **0.52–0.55** across the four devices and **0.45** on the plaster wall. Check the result under Morning and Rain lighting.
3. **Validate and enable.** Export the collection from Blender. Run `npm run assets:validate -- --file public/models/mattie-terminal.glb --prop mattie-terminal` for a single file. Set the prop’s `enabled` flag in [manifest.json](../public/models/manifest.json), increment `version` when replacing a deployed file, and run `npm run assets:validate` again. Use a self-contained GLB with embedded texture data. Meshopt compression is optional.

Use the Inspector menu to compare **Auto (GLB)** and **Procedural**. Add `?assets=procedural` to start in procedural mode. Phase 8.3 enables all five props in the shipped manifest.
