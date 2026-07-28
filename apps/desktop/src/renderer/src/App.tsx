import { SessionProvider } from './state/SessionContext'
import AppShell from './layout/AppShell'
import './App.css'

export default function App(): JSX.Element {
  return (
    <SessionProvider>
      <AppShell />
    </SessionProvider>
  )
}
