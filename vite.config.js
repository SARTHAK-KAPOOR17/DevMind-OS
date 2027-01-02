import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Other branches of the project are checked out in there, with tens of thousands of files.
  server: { watch: { ignored: ['**/.claude/**'] } },
})
