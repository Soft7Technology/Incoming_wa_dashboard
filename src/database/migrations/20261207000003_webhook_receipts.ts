import { Knex } from 'knex';
export async function up(db: Knex) {
  await db.schema.createTable('webhook_receipts', table => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('webhook_id').notNullable().references('id').inTable('webhooks');
    table.uuid('company_id').notNullable();
    table.uuid('user_id').notNullable();
    table.uuid('delivery_id').notNullable().references('id').inTable('webhook_logs');
    table.jsonb('payload').notNullable();
    table.jsonb('response_body').notNullable();
    table.integer('response_status_code').notNullable();
    table.timestamp('created_at', {useTz:true}).defaultTo(db.fn.now());
    table.index(['webhook_id', 'user_id', 'created_at']);
  });
}
export async function down(db: Knex) { await db.schema.dropTable('webhook_receipts'); }
