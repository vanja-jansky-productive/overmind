import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from '@/App'
import { installMotionPause } from '@/lib/motion'
import { installViewportHeight } from '@/lib/viewport'
import './index.css'

installViewportHeight()
installMotionPause()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
