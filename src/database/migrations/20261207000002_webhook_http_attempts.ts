import { Knex } from 'knex';
export async function up(db: Knex) {
  await db.schema.createTable('webhook_http_attempts', table => {
    table.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
    table.uuid('webhook_id').notNullable().references('id').inTable('webhooks');
    table.uuid('log_id').notNullable().references('id').inTable('webhook_logs');
    table.uuid('company_id').notNullable();
    table.uuid('user_id').nullable();
    table.string('event_type', 100).notNullable();
    table.text('request_url').notNullable();
    table.jsonb('request_payload').notNullable();
    table.string('status', 20).notNullable().defaultTo('started');
    table.integer('response_status_code');
    table.jsonb('response_body');
    table.text('error_message');
    table.integer('duration_ms');
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
    table.timestamp('completed_at', { useTz: true });
    table.index(['company_id', 'user_id', 'webhook_id', 'created_at']);
    table.index(['log_id']);
  });
}
export async function down(db: Knex) { await db.schema.dropTable('webhook_http_attempts'); }
