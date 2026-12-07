import './web-shim'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { MiniShow } from './components/show/MiniShow'
import { ErrorBoundary } from './ErrorBoundary'
import './styles/tokens.css'
import './styles/chrome.css'
import './styles/canvas.css'
import './styles/panels.css'
import './styles/show.css'
import './styles/touch.css'
import './styles/mini.css'
import { applyTouchMode } from './touch'

applyTouchMode()

window.onerror = (msg, src, line, col, err) => {
  console.error('[RENDERER CRASH]', msg, src, line, col, err)
}
window.onunhandledrejection = (e) => {
  console.error('[UNHANDLED REJECTION]', e.reason)
}

// Varnost showa: datoteka, spuščena kamorkoli, kjer je nihče ne sprejme, ne sme odpreti
// datoteke namesto appa (Chrome in Electron to naredita privzeto). Cilji, ki spust sprejmejo
// (platno, steza zvoka), pokličejo preventDefault sami in imajo prednost.
window.addEventListener('dragover', e => {
  if (e.defaultPrevented) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none'
})
window.addEventListener('drop', e => { if (!e.defaultPrevented) e.preventDefault() })

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      {/* The mini show window (a second window of the app) shows only that */}
      {new URLSearchParams(location.search).get('mini') === '1' ? <MiniShow /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
)
