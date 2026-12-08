import { StrictMode, Suspense, lazy, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { ToastProvider } from './components/ui'

// "#/phone" opens the single-phone wallet (for real phones); anything else
// opens the presenter's console. The phone wallet (and its QR scanner) is a
// separate chunk, loaded in one go when the phone first opens the page, so
// everything it needs offline is already on the phone.
const PhoneApp = lazy(() => import('./PhoneApp.jsx'))
const isPhoneRoute = () => window.location.hash.startsWith('#/phone')

function Root() {
  const [phone, setPhone] = useState(isPhoneRoute)
  useEffect(() => {
    const onHash = () => setPhone(isPhoneRoute())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  return phone ? (
    <ToastProvider>
      <Suspense fallback={null}>
        <PhoneApp />
      </Suspense>
    </ToastProvider>
  ) : (
    <App />
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
