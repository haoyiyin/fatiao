import { SessionProvider } from './state/SessionContext'
import AppShell from './layout/AppShell'
import { SlotHost } from './slots/SlotHost'
import './App.css'

export default function App(): JSX.Element {
  return (
    <SessionProvider>
      <SlotHost>
        <AppShell />
      </SlotHost>
    </SessionProvider>
  )
}
