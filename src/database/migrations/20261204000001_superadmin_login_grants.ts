import { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('superadmin_login_grants', table => {
    table.uuid('id').primary();
    table.string('code_hash', 64).notNullable().unique();
    table.uuid('actor_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('company_id').notNullable().references('id').inTable('companies').onDelete('CASCADE');
    table.string('reason', 1000).notNullable();
    table.timestamp('expires_at', { useTz: true }).notNullable().index();
    table.timestamp('consumed_at', { useTz: true });
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('superadmin_login_grants');
}
