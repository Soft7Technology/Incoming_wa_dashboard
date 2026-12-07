import { Knex } from 'knex';

export const PLATFORM_FEE_TYPES = ['subscription_commission', 'subscription_extension', 'plan_addon'];

/** A company wallet and its superadmin's user wallet may share a company ID. */
export function companyWallet(query: Knex.QueryBuilder, db: Knex | Knex.Transaction) {
  return query.whereNotExists(db('users as wallet_owner').select(db.raw('1'))
    .whereRaw('wallet_owner.id = credit_transactions.user_id').where('wallet_owner.role', 'superadmin'));
}

export function platformFees(query: Knex.QueryBuilder, db: Knex | Knex.Transaction) {
  return query.where('type', 'credit').whereIn('reference_type', PLATFORM_FEE_TYPES)
    .whereExists(db('users as wallet_owner').select(db.raw('1'))
      .whereRaw('wallet_owner.id = credit_transactions.user_id').where('wallet_owner.role', 'superadmin'));
}


export function platformWallet(query: Knex.QueryBuilder, db: Knex | Knex.Transaction) {
  return query.where(builder => builder
    .where(credit => credit.where('type', 'credit').whereIn('reference_type', PLATFORM_FEE_TYPES))
    .orWhere({ type: 'debit', reference_type: 'superadmin_transfer' }))
    .whereExists(db('users as wallet_owner').select(db.raw('1'))
      .whereRaw('wallet_owner.id = credit_transactions.user_id').where('wallet_owner.role', 'superadmin'));
}

/** Reporting projection: grants remain company credits and never debit the user wallet. */
export function platformHistory(db: Knex | Knex.Transaction, userId: string) {
  const columns = ['id', 'company_id', 'type', 'amount', 'balance_before', 'balance_after',
    'reference_type', 'reference_id', 'description', 'created_by', 'meta_data', 'created_at', 'company_name', 'user_id'];
  const receipts = platformWallet(db('credit_transactions'), db).where('user_id', userId)
    .select(columns).select(db.raw('true as affects_wallet_balance, NULL::uuid as source_transaction_id'));
  const grants = db('credit_transactions as g').leftJoin('companies as c', 'c.id', 'g.company_id')
    .whereNull('g.user_id').where('g.type', 'credit').where('g.amount', '>', 0)
    .whereIn('g.reference_type', ['manual', 'superadmin_manual'])
    .whereRaw('COALESCE(g.created_by, g.balance_transafered_by::text) = ?', [userId])
    .whereExists(db('users as actor').select(db.raw('1')).where('actor.id', userId).where('actor.role', 'superadmin'))
    .whereNotExists(db('credit_transactions as paired').select(db.raw('1'))
      .where('paired.user_id', userId).where('paired.type', 'debit').where('paired.reference_type', 'superadmin_transfer')
      .whereRaw('paired.company_id = g.company_id AND paired.reference_id = g.reference_id'))
    .select('g.id', 'g.company_id').select(db.raw("'debit'::text as type"))
    .select('g.amount').select(db.raw('NULL::numeric as balance_before, NULL::numeric as balance_after'))
    .select(db.raw("'superadmin_allocation'::text as reference_type"))
    .select(db.raw('COALESCE(g.reference_id, g.id) as reference_id'))
    .select(db.raw("'Company credit allocation (no wallet deduction): ' || COALESCE(g.company_name, c.name, g.company_id::text) || ' — ' || COALESCE(g.description, '') as description"))
    .select('g.created_by')
    .select(db.raw("COALESCE(g.meta_data, '{}'::jsonb) || jsonb_build_object('affects_wallet_balance', false, 'source_transaction_id', g.id, 'source_reference_type', g.reference_type) as meta_data"))
    .select('g.created_at').select(db.raw('COALESCE(g.company_name, c.name) as company_name'))
    .select(db.raw('?::uuid as user_id', [userId]))
    .select(db.raw('false as affects_wallet_balance, g.id as source_transaction_id'));
  return db.from(receipts.unionAll([grants]).as('credit_transactions'));
}
