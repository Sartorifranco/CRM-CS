import '@fastify/jwt';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId?: string;
    superAdminId?: string;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: {
      tenantId: string;
      userId: string;
      superAdminId?: string;
      /** `tokenVersion` de la fila (User o SuperAdmin) al emitir el token. */
      tokenVersion: number;
    };
    user: {
      tenantId: string;
      userId: string;
      superAdminId?: string;
      tokenVersion: number;
    };
  }
}
