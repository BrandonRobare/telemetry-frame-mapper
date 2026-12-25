import TeslaReconstruct from '../tesla/TeslaReconstruct'
import TabHeader from '../../shared/components/TabHeader'
import { useSessionSource } from '../../shared/pipeline/useSessionSource'
import ReconstructTab from './ReconstructTab'

/** Reconstruct's body depends on where the footage came from. */
export default function ReconstructSection() {
  if (useSessionSource() !== 'tesla') return <ReconstructTab />
  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <TabHeader title="Reconstruct" description="Build a 3D scene from this session." />
      <TeslaReconstruct />
    </div>
  )
}
