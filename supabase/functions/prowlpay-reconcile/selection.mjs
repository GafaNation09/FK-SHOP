export function mergeReconcileCandidateOrders(...groups) {
  const byOrder = new Map();
  for (const group of groups) {
    for (const order of group || []) {
      if (!order || !order.id) continue;
      const incoming = Array.isArray(order.payment_transactions)
        ? order.payment_transactions
        : order.payment_transactions ? [order.payment_transactions] : [];
      const current = byOrder.get(order.id);
      if (!current) {
        byOrder.set(order.id, { ...order, payment_transactions: incoming.slice() });
        continue;
      }
      const transactions = new Map(current.payment_transactions.map((transaction) => [transaction.id, transaction]));
      for (const transaction of incoming) {
        if (transaction && transaction.id) transactions.set(transaction.id, transaction);
      }
      current.payment_transactions = [...transactions.values()];
    }
  }
  return [...byOrder.values()];
}
