import { QueryClient } from '@tanstack/react-query'

// The local server is reachable even when the browser reports a network outage.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { networkMode: 'always', retry: 1, refetchOnWindowFocus: false },
    mutations: { networkMode: 'always' },
  },
})
