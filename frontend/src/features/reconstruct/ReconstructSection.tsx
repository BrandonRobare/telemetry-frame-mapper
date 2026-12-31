import TeslaReconstruct from '../tesla/TeslaReconstruct'
import { useSessionSource } from '../../shared/pipeline/useSessionSource'
import ReconstructTab from './ReconstructTab'

/** Reconstruct's body depends on where the footage came from. */
export default function ReconstructSection() {
  return useSessionSource() === 'tesla' ? <TeslaReconstruct /> : <ReconstructTab />
}
