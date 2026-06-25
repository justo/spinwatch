import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { vi, beforeEach, describe, test, expect } from 'vitest'
import Logs from './Logs'

// Mock the API so we can assert exactly what the page asks the server for.
const { getLogs } = vi.hoisted(() => ({ getLogs: vi.fn() }))
vi.mock('../api', () => ({
  api: { getLogs, logsDownloadUrl: '/api/probe/logs/download' },
}))

beforeEach(() => {
  getLogs.mockReset()
  getLogs.mockResolvedValue({ entries: [], has_more: false })
})

describe('Logs fetch wiring', () => {
  test('live tail (ALL, no search) fetches the 2k window with no level/search', async () => {
    render(<Logs />)
    await waitFor(() => expect(getLogs).toHaveBeenCalled())
    expect(getLogs.mock.calls[0]![0]).toEqual({ limit: 2000 })
  })

  test('selecting a level chip drives a server-side level query', async () => {
    render(<Logs />)
    await waitFor(() => expect(getLogs).toHaveBeenCalled())

    fireEvent.click(screen.getByText('WARN'))
    await waitFor(() =>
      expect(getLogs).toHaveBeenCalledWith({ limit: 2000, level: 'WARN' }),
    )
  })

  test('typing in search drives a debounced server-side search query', async () => {
    render(<Logs />)
    await waitFor(() => expect(getLogs).toHaveBeenCalled())

    fireEvent.change(screen.getByPlaceholderText('filter messages…'), {
      target: { value: 'smartctl' },
    })
    await waitFor(() =>
      expect(getLogs).toHaveBeenCalledWith({ limit: 2000, search: 'smartctl' }),
    )
  })

  test('level and search combine into one query', async () => {
    render(<Logs />)
    await waitFor(() => expect(getLogs).toHaveBeenCalled())

    fireEvent.click(screen.getByText('ERROR'))
    fireEvent.change(screen.getByPlaceholderText('filter messages…'), {
      target: { value: '/dev/sdb' },
    })
    await waitFor(() =>
      expect(getLogs).toHaveBeenCalledWith({ limit: 2000, level: 'ERROR', search: '/dev/sdb' }),
    )
  })
})
