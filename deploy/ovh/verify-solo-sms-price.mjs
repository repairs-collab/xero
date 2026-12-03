// Read only the configured Solo overage price. Never log credentials or provider data.
const key = process.env.STRIPE_SECRET_KEY ?? '';
const id = process.env.STRIPE_SMS_OVERAGE_PRICE_ID ?? '';

async function verifyPrice() {
  if (!/^(?:sk|rk)_live_[A-Za-z0-9]+$/.test(key) || !/^price_[A-Za-z0-9]+$/.test(id)) {
    return 'STRIPE_PRICE_CONFIGURATION_UNAVAILABLE';
  }

  try {
    const response = await fetch('https://api.stripe.com/v1/prices/' + id, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return `STRIPE_PRICE_LOOKUP_HTTP_${response.status}`;

    const price = await response.json();
    if (
      price?.object !== 'price' || price.id !== id || price.livemode !== true ||
      price.active !== true || price.currency !== 'aud' || price.unit_amount !== 11 ||
      price.type !== 'one_time' || price.billing_scheme !== 'per_unit'
    ) {
      return 'STRIPE_PRICE_DOES_NOT_MATCH_SOLO_OVERAGE';
    }

    return price.tax_behavior === 'exclusive'
      ? 'STRIPE_LIVE_SOLO_OVERAGE_AUD_11_CENTS_TAX_EXCLUSIVE_VERIFIED'
      : 'STRIPE_LIVE_SOLO_OVERAGE_AUD_11_CENTS_TAX_BEHAVIOR_UNVERIFIED';
  } catch {
    return 'STRIPE_PRICE_LOOKUP_UNAVAILABLE';
  }
}

const result = await verifyPrice();
console.log(result);
process.exitCode = result === 'STRIPE_LIVE_SOLO_OVERAGE_AUD_11_CENTS_TAX_EXCLUSIVE_VERIFIED' ? 0 : 1;
