import { Canvas } from '@react-three/fiber'
import { lazy, memo, Suspense } from 'react'
import { NoToneMapping, PCFShadowMap } from 'three'
import type { CalmChoreography } from '../core/attention/calmChoreography'
import { useDeskStore } from '../core/deskStore'
import { selectStageFrameLoop } from '../peripheral/peripheralState'
import CameraRig from './CameraRig'
import Stage from './Stage'
import StudioLighting from './lighting/StudioLighting'
import { DeskMaterialsProvider } from './materials/proceduralTextures'
import DeskContacts from './lighting/DeskContacts'
import PostEffects from './effects/PostEffects'
import MattieTerminal from './props/MattieTerminal'
import TactileDeck from './props/TactileDeck'
import CantileverLamp from './props/CantileverLamp'
import FlipClock from './props/FlipClock'
import { propPlacements } from './assets/propPlacements'

const overview = () => useDeskStore.getState().setCameraFocus('overview')
const MaterialInspector = lazy(() => import('./MaterialInspector'))

export default memo(function DeskScene({ onTerminalFramed, choreography,
  cameraGlideOnIntervention = true, cameraChoreographyBlocked = false }: {
  onTerminalFramed: (framed: boolean) => void
  choreography?: CalmChoreography
  cameraGlideOnIntervention?: boolean
  cameraChoreographyBlocked?: boolean
}) {
  const intervention = choreography?.phase === 'intervention'
  const inspectMaterials = useDeskStore(s => s.inspectorMode !== 'beauty')
  const hibernated = useDeskStore(s => s.isStageHibernated)
  const navigating = useDeskStore(s => s.remoteView?.state === 'active')
  const frameloop = selectStageFrameLoop(hibernated)
  return <div className="console-scene" aria-label="Interactive 3D model of the Mattie desk" data-stage-hibernated={hibernated} data-render-loop={frameloop}>
    <Canvas frameloop={frameloop} camera={{ fov: 30, near: 0.1, far: 150, position: [-6, 7, 11] }}
      shadows={{ type: PCFShadowMap }} dpr={[1, 2]} flat
      gl={{ alpha: false, antialias: false, toneMapping: NoToneMapping, powerPreference: 'high-performance' }}
      onCreated={({ gl }) => gl.setClearColor('#eae7e0')}
      onPointerMissed={overview}
      fallback={<div className="renderer-message">Enable WebGL 2 to view the desk.</div>}>
      <Suspense fallback={null}>
        <DeskMaterialsProvider>
          <StudioLighting focusDimFactor={choreography?.focusDimFactor} />
          <group onClick={event => { if (event.delta < 4) overview() }}>
            <Stage />
            <group {...propPlacements['mattie-terminal']}>
              <MattieTerminal />
            </group>
            <group {...propPlacements['tactile-deck']}>
              <TactileDeck intervention={intervention} />
            </group>
            <group {...propPlacements['cantilever-lamp']}>
              <CantileverLamp intervention={intervention} />
            </group>
            <group {...propPlacements['flip-clock']}>
              <FlipClock />
            </group>
          </group>
          <DeskContacts />
          <CameraRig onTerminalFramed={onTerminalFramed} phase={choreography?.phase} cameraTarget={choreography?.cameraTarget}
            choreographyBlocked={navigating || !cameraGlideOnIntervention || cameraChoreographyBlocked || inspectMaterials} />
          {inspectMaterials && <Suspense fallback={null}><MaterialInspector /></Suspense>}
          <PostEffects />
        </DeskMaterialsProvider>
      </Suspense>
    </Canvas>
  </div>
})
