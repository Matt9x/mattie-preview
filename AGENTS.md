# Mattie project rules

## Design

Build for Braun and Dieter Rams functionalism, Teenage Engineering tactile hardware, and architectural scale-model lighting. Keep the desk quiet, legible, and physical. Use signal orange for approval controls, the rotary index, and critical indicators.

Exclude cyberpunk purple or pink neon, RGB gaming glows, cluttered desk props, decorative cursor trails, bloated sidebars, and heavy UI frameworks. Generate showcase geometry, textures, reflections, and sounds locally.

## Architecture

The renderer in `src/scene/` consumes normalized state and commands through `src/core/deskStore.ts`. Scene modules must never import or know about specific AI agent providers. Keep transport, event normalization, and demo scheduling in adapters. Keep the five hero props independently replaceable.

## Verification

Every pull request must pass `npm run typecheck` and `npm run build` with zero errors. Verify resource ownership and cleanup for new GPU resources, timers, listeners, connections, and Web Audio nodes.
