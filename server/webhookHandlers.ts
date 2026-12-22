import type Stripe from 'stripe';
import { getStripeSync } from './stripeClient';
import { handleStripeEvent } from './payments/core';

export class WebhookHandlers {
  static async processWebhook(payload: Buffer, signature: string): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error(
        'STRIPE WEBHOOK ERROR: Payload must be a Buffer. ' +
        'Received type: ' + typeof payload + '. ' +
        'This usually means express.json() parsed the body before reaching this handler. ' +
        'FIX: Ensure webhook route is registered BEFORE app.use(express.json()).'
      );
    }

    // First, let the stripe-replit-sync library verify the signature and
    // mirror the event into the stripe.* tables.
    const sync = await getStripeSync();
    await sync.processWebhook(payload, signature);

    // Then hand it to the one payment recorder (server/payments/core.ts).
    // The event only says WHICH checkout changed; the recorder re-reads that
    // checkout from Stripe before it marks anything paid, so the order events
    // arrive in, repeats and replays don't matter.
    //
    // Errors are NOT swallowed: a failure returns a non-2xx to Stripe, which
    // retries for up to three days. The background reconciler covers the rest.
    const event = JSON.parse(payload.toString()) as Stripe.Event;
    console.log(`[Webhook] ${event.id}: ${event.type} for ${(event.data?.object as any)?.id || 'unknown'}`);
    await handleStripeEvent(event);
  }
}
