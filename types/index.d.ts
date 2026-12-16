export type BusyView = {
  isBusy: boolean
  frame: number
  agents: number
  shells: number
  isAwake: boolean
}

// A shell the main conversation left running in the background: its task id
// and the id of the Bash call that started it, either of which its
// notification names when it ends.
export type BackgroundShell = { taskId: string; toolUseId: string }

declare module 'claude-code' {
  interface PluginState {
    'busy-dancer': { view: BusyView; startSent: boolean; shells: BackgroundShell[] }
  }
}
