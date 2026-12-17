export const PAYSTACK_API_ORIGIN = 'https://api.paystack.co'
export const PAYSTACK_PROVIDER = 'Paystack Kenya M-Pesa STK'

export function paystackSubunitsMatchKes(amountKes: unknown, amountSubunits: unknown): boolean {
  const kes = Number(amountKes)
  const subunits = Number(amountSubunits)
  return Number.isSafeInteger(kes) && kes >= 1 && kes <= 150_000
    && Number.isSafeInteger(amountSubunits) && amountSubunits === kes * 100
}
