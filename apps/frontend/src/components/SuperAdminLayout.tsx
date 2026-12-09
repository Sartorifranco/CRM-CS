import { Link, Outlet } from 'react-router-dom'
import { useSuperAdminAuth } from '../context/SuperAdminAuthContext.tsx'

export function SuperAdminLayout() {
  const { logout } = useSuperAdminAuth()

  return (
    <div className="superadmin-shell">
      <header className="superadmin-header">
        <Link to="/superadmin" className="superadmin-brand">
          <span className="brand-word">kora</span>
          <span className="superadmin-brand-label">Super Admin</span>
        </Link>
        <button type="button" className="btn btn-ghost" onClick={logout}>
          Cerrar sesión
        </button>
      </header>
      <main className="superadmin-main">
        <Outlet />
      </main>
    </div>
  )
}
