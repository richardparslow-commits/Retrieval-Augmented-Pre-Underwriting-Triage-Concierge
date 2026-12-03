/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SCHEDULING_URL?: string
  /** RATC-003 build-time intake lock: locked unless this is exactly "false". */
  readonly VITE_INTAKE_LOCKED?: string
}

interface Window {
  dataLayer?: Record<string, unknown>[]
}
