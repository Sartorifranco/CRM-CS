import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createPaymentPreference,
  createPreapproval,
  MercadoPagoError,
  subscriptionBackUrl,
} from './mercadopago';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createPaymentPreference', () => {
  it('arma el request de Checkout Pro y devuelve el init_point', async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const result = await createPaymentPreference(
      { accessToken: 'APP_USR-token-123', description: 'Plan mensual', amount: 1500.5 },
      async (url, init) => {
        captured = { url, init: init ?? {} };
        return jsonResponse(201, { id: 'pref-1', init_point: 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1' });
      },
    );

    assert.deepEqual(result, {
      url: 'https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1',
    });
    assert.ok(captured);
    assert.equal(captured.url, 'https://api.mercadopago.com/checkout/preferences');
    assert.equal(captured.init.method, 'POST');
    const headers = captured.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer APP_USR-token-123');
    assert.equal(headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(String(captured.init.body)), {
      items: [{ title: 'Plan mensual', quantity: 1, unit_price: 1500.5 }],
    });
  });

  it('un token inválido (401) sale como MercadoPagoError sin exponer el token', async () => {
    await assert.rejects(
      createPaymentPreference(
        { accessToken: 'APP_USR-secreto', description: 'Plan', amount: 10 },
        async () => jsonResponse(401, { message: 'invalid access token', status: 401 }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof MercadoPagoError);
        assert.equal(error.code, 'invalid_token');
        assert.equal(error.status, 401);
        assert.ok(!error.message.includes('APP_USR-secreto'));
        return true;
      },
    );
  });

  it('otros errores de la API incluyen el mensaje de Mercado Pago', async () => {
    await assert.rejects(
      createPaymentPreference(
        { accessToken: 'token', description: 'Plan', amount: 10 },
        async () => jsonResponse(400, { message: 'items.unit_price invalid' }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof MercadoPagoError);
        assert.equal(error.code, 'api_error');
        assert.match(error.message, /items\.unit_price invalid/);
        return true;
      },
    );
  });

  it('un fallo de red o una respuesta sin init_point también son MercadoPagoError', async () => {
    await assert.rejects(
      createPaymentPreference(
        { accessToken: 'token', description: 'Plan', amount: 10 },
        async () => {
          throw new TypeError('fetch failed');
        },
      ),
      (error: unknown) => error instanceof MercadoPagoError && error.code === 'network_error',
    );

    await assert.rejects(
      createPaymentPreference(
        { accessToken: 'token', description: 'Plan', amount: 10 },
        async () => jsonResponse(200, { id: 'pref-1' }),
      ),
      (error: unknown) => error instanceof MercadoPagoError && error.code === 'invalid_response',
    );

    await assert.rejects(
      createPaymentPreference(
        { accessToken: 'token', description: 'Plan', amount: 10 },
        async () => new Response('<html>502</html>', { status: 502 }),
      ),
      (error: unknown) => error instanceof MercadoPagoError && error.code === 'api_error',
    );
  });

  it('rechaza montos inválidos sin llamar a la API', async () => {
    let called = false;
    await assert.rejects(
      createPaymentPreference({ accessToken: 'token', description: 'Plan', amount: 0 }, async () => {
        called = true;
        return jsonResponse(200, {});
      }),
      (error: unknown) => error instanceof MercadoPagoError,
    );
    assert.equal(called, false);
  });
});

describe('createPreapproval', () => {
  it('arma el POST /preapproval y devuelve init_point', async () => {
    let captured: { url: string; body: unknown } | undefined;
    const result = await createPreapproval(
      {
        accessToken: 'APP_USR-plat',
        reason: 'Suscripción Kora',
        externalReference: 'tenant-1',
        payerEmail: 'admin@example.com',
        amount: 55_000,
        backUrl: 'https://app.example.com/configuracion?tab=billing',
      },
      async (url, init) => {
        captured = { url, body: JSON.parse(String(init?.body ?? '{}')) };
        return jsonResponse(201, {
          id: 'preapp-1',
          init_point: 'https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=preapp-1',
          status: 'pending',
        });
      },
    );

    assert.equal(result.id, 'preapp-1');
    assert.equal(result.status, 'pending');
    assert.match(result.initPoint, /preapp-1/);
    assert.ok(captured);
    assert.equal(captured.url, 'https://api.mercadopago.com/preapproval');
    assert.deepEqual(captured.body, {
      reason: 'Suscripción Kora',
      external_reference: 'tenant-1',
      payer_email: 'admin@example.com',
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: 55_000,
        currency_id: 'ARS',
      },
      back_url: 'https://app.example.com/configuracion?tab=billing',
      status: 'pending',
    });
  });
});

describe('subscriptionBackUrl', () => {
  it('usa PUBLIC_APP_URL solo si es https; si no, fallback', () => {
    const prevPublic = process.env.PUBLIC_APP_URL;
    const prevBack = process.env.MP_SUBSCRIPTION_BACK_URL;
    try {
      process.env.PUBLIC_APP_URL = 'https://app.kora.test/';
      process.env.MP_SUBSCRIPTION_BACK_URL = '';
      assert.equal(subscriptionBackUrl(), 'https://app.kora.test/configuracion?tab=billing');

      process.env.PUBLIC_APP_URL = 'http://116.203.208.191';
      process.env.MP_SUBSCRIPTION_BACK_URL = 'https://custom.example/back';
      assert.equal(subscriptionBackUrl(), 'https://custom.example/back');

      process.env.MP_SUBSCRIPTION_BACK_URL = '';
      assert.equal(subscriptionBackUrl(), 'https://www.mercadopago.com.ar');
    } finally {
      process.env.PUBLIC_APP_URL = prevPublic;
      process.env.MP_SUBSCRIPTION_BACK_URL = prevBack;
    }
  });
});
