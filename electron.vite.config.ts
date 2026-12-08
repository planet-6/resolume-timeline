import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react()],
    // Tablica prenese okno prek Wi-Fi: minificirano 546 KB namesto 970 KB (gzip 181 KB, web-server)
    build: { minify: 'esbuild' }
  }
})
