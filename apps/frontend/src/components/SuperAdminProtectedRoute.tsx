import { Navigate, Outlet } from 'react-router-dom'
import { useSuperAdminAuth } from '../context/SuperAdminAuthContext.tsx'

export function SuperAdminProtectedRoute() {
  const { token } = useSuperAdminAuth()
  if (!token) {
    return <Navigate to="/superadmin/login" replace />
  }
  return <Outlet />
}
