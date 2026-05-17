import type { StateCreator } from 'zustand'

export type ConnectionSlice = {
  connectionStatus: 'connecting' | 'connected' | 'disconnected'
  connectionError: string | null
  setConnectionStatus: (status: ConnectionSlice['connectionStatus']) => void
  setConnectionError: (error: string | null) => void
}

export const createConnectionSlice: StateCreator<
  ConnectionSlice,
  [],
  [],
  ConnectionSlice
> = (set) => ({
  connectionStatus: 'disconnected',
  connectionError: null,

  setConnectionStatus: (status) => {
    set({ connectionStatus: status })
  },

  setConnectionError: (error) => {
    set({ connectionError: error })
  },
})
