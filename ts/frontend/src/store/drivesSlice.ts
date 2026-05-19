import type { StateCreator } from 'zustand'
import { type Disk, api } from '../api'

export type DrivesSlice = {
  drives: Record<number, Disk>
  lastUpdated: Date | null
  wakeSignal: number
  setDrives: (disks: Disk[]) => void
  updateDrive: (patch: Partial<Disk> & { id: number }) => void
  loadDrives: () => Promise<void>
  bumpWakeSignal: () => void
}

export const createDrivesSlice: StateCreator<DrivesSlice, [], [], DrivesSlice> = (set, get) => ({
  drives: {},
  lastUpdated: null,
  wakeSignal: 0,

  setDrives: (disks) => {
    const map: Record<number, Disk> = {}
    for (const disk of disks) {
      map[disk.id] = disk
    }
    set({ drives: map, lastUpdated: new Date() })
  },

  updateDrive: (patch) => {
    set((state) => {
      const existing = state.drives[patch.id]
      if (existing === undefined) return state
      return {
        drives: { ...state.drives, [patch.id]: { ...existing, ...patch } },
        lastUpdated: new Date(),
      }
    })
  },

  loadDrives: async () => {
    const disks = await api.getDisks()
    get().setDrives(disks)
  },

  bumpWakeSignal: () => set(s => ({ wakeSignal: s.wakeSignal + 1 })),
})
