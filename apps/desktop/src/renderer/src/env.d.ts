/// <reference types="vite/client" />

interface Window {
  api: {
    sidecarPing: () => Promise<unknown>
    automationPing: () => Promise<unknown>
    automationMoveTo: (x: number, y: number) => Promise<unknown>
    automationLeftClick: () => Promise<unknown>
    automationKeyPress: (vk: number) => Promise<unknown>
    automationGetColor: (x: number, y: number) => Promise<unknown>
  }
}
