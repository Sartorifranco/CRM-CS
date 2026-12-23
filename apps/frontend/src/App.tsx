import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { AppLayout } from './components/AppLayout.tsx'
import { ConfirmProvider } from './components/ConfirmDialog.tsx'
import { ProtectedRoute } from './components/ProtectedRoute.tsx'
import { SuperAdminLayout } from './components/SuperAdminLayout.tsx'
import { SuperAdminProtectedRoute } from './components/SuperAdminProtectedRoute.tsx'
import { AuthProvider } from './context/AuthContext.tsx'
import { SuperAdminAuthProvider } from './context/SuperAdminAuthContext.tsx'
import { ForgotPasswordPage } from './pages/ForgotPasswordPage.tsx'
import { AuditLogPage } from './pages/AuditLogPage.tsx'
import { AppointmentsPage } from './pages/AppointmentsPage.tsx'
import { CampaignsPage } from './pages/CampaignsPage.tsx'
import { ContactDetailPage } from './pages/ContactDetailPage.tsx'
import { ContactsPage } from './pages/ContactsPage.tsx'
import { DashboardPage } from './pages/DashboardPage.tsx'
import { InboxPage } from './pages/InboxPage.tsx'
import { OnboardingPage } from './pages/OnboardingPage.tsx'
import { PipelinePage } from './pages/PipelinePage.tsx'
import { LoginPage } from './pages/LoginPage.tsx'
import { PrivacyPolicyPage } from './pages/PrivacyPolicyPage.tsx'
import { RegisterPage } from './pages/RegisterPage.tsx'
import { ResetPasswordPage } from './pages/ResetPasswordPage.tsx'
import { SettingsPage } from './pages/SettingsPage.tsx'
import { MercadoLibreCallbackPage } from './pages/MercadoLibreCallbackPage.tsx'
import { PublicQuotePage } from './pages/PublicQuotePage.tsx'
import { QuotesPage } from './pages/QuotesPage.tsx'
import { TermsPage } from './pages/TermsPage.tsx'
import { SuperAdminLoginPage } from './pages/SuperAdminLoginPage.tsx'
import { SuperAdminTenantDetailPage } from './pages/SuperAdminTenantDetailPage.tsx'
import { SuperAdminTenantsPage } from './pages/SuperAdminTenantsPage.tsx'
import { TasksPage } from './pages/TasksPage.tsx'
import { StoreCategoriesPage } from './pages/store/StoreCategoriesPage.tsx'
import { StoreHomePage } from './pages/store/StoreHomePage.tsx'
import { StoreInventoryPage } from './pages/store/StoreInventoryPage.tsx'
import { StoreOrderDetailPage } from './pages/store/StoreOrderDetailPage.tsx'
import { StoreOrdersPage } from './pages/store/StoreOrdersPage.tsx'
import { StoreProductEditorPage } from './pages/store/StoreProductEditorPage.tsx'
import { StoreProductsPage } from './pages/store/StoreProductsPage.tsx'
import { StoreSettingsPage } from './pages/store/StoreSettingsPage.tsx'

function SettingsAliasRedirect() {
  const { search } = useLocation()
  return <Navigate to={{ pathname: '/configuracion', search }} replace />
}

export default function App() {
  return (
    <AuthProvider>
      <SuperAdminAuthProvider>
        <ConfirmProvider>
          <BrowserRouter>
            <Routes>
            <Route path="/superadmin/login" element={<SuperAdminLoginPage />} />
            <Route element={<SuperAdminProtectedRoute />}>
              <Route element={<SuperAdminLayout />}>
                <Route path="/superadmin" element={<SuperAdminTenantsPage />} />
                <Route path="/superadmin/tenant/:id" element={<SuperAdminTenantDetailPage />} />
              </Route>
            </Route>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route path="/legal/terminos" element={<TermsPage />} />
            <Route path="/legal/privacidad" element={<PrivacyPolicyPage />} />
            <Route path="/presupuesto/:token" element={<PublicQuotePage />} />
            <Route element={<ProtectedRoute />}>
              <Route path="bienvenida" element={<OnboardingPage />} />
              <Route element={<AppLayout />}>
                <Route index element={<DashboardPage />} />
                <Route path="bandeja" element={<InboxPage />} />
                <Route path="contactos" element={<ContactsPage />} />
                <Route path="mercadolibre/vuelta" element={<MercadoLibreCallbackPage />} />
                <Route path="contactos/:id" element={<ContactDetailPage />} />
                <Route path="pipeline" element={<PipelinePage />} />
                <Route path="presupuestos" element={<QuotesPage />} />
                <Route path="turnos" element={<AppointmentsPage />} />
                <Route path="tareas" element={<TasksPage />} />
                <Route path="campanas" element={<CampaignsPage />} />
                <Route path="actividad" element={<AuditLogPage />} />
                <Route path="configuracion" element={<SettingsPage />} />
                <Route path="settings" element={<SettingsAliasRedirect />} />
                <Route path="tienda" element={<StoreHomePage />} />
                <Route path="tienda/pedidos" element={<StoreOrdersPage />} />
                <Route path="tienda/pedidos/:id" element={<StoreOrderDetailPage />} />
                <Route path="tienda/productos" element={<StoreProductsPage />} />
                <Route path="tienda/productos/nuevo" element={<StoreProductEditorPage />} />
                <Route path="tienda/productos/:id" element={<StoreProductEditorPage />} />
                <Route path="tienda/categorias" element={<StoreCategoriesPage />} />
                <Route path="tienda/inventario" element={<StoreInventoryPage />} />
                <Route path="tienda/configuracion" element={<StoreSettingsPage />} />
              </Route>
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </BrowserRouter>
        </ConfirmProvider>
      </SuperAdminAuthProvider>
    </AuthProvider>
  )
}
