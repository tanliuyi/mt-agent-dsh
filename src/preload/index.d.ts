import type { DshBridge } from '../shared/dsh'

declare global {
  interface Window {
    api: { dsh: DshBridge }
  }
}
