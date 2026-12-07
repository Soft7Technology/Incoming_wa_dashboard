import { Knex } from 'knex';
export async function up(db: Knex) {
  await db.schema.alterTable('webhooks', table => {
    table.uuid('user_id').nullable().references('id').inTable('users').onDelete('CASCADE');
    table.index(['company_id', 'user_id']);
  });
}
export async function down(db: Knex) {
  await db.schema.alterTable('webhooks', table => { table.dropIndex(['company_id', 'user_id']); table.dropColumn('user_id'); });
}
