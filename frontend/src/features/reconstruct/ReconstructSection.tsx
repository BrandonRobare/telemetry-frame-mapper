import TeslaReconstruct from '../tesla/TeslaReconstruct'
import { useSessionSource } from '../../shared/pipeline/useSessionSource'
import ReconstructTab from './ReconstructTab'

/** Reconstruct's body depends on where the footage came from. */
export default function ReconstructSection() {
  if (useSessionSource() !== 'tesla') return <ReconstructTab />
  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <h1 className="sr-only">Reconstruct</h1>
      <TeslaReconstruct />
    </div>
  )
}
