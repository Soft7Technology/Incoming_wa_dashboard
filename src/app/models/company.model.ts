import { BaseModel } from '@surefy/models/base.model';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP404Error from '@surefy/exceptions/HTTP404Error';
import { findSuspendedCompanyAccess, findSuspendedCompanyLoginBranding } from '@surefy/utils/companySuspensionAccess';

class CompanyModel extends BaseModel {
  constructor() {
    super('companies');
  }

  /** Background sends must recheck account state even when no JWT request is involved. */
  async canSend(companyId: string, userId: string) {
    return await this.db('companies as c').join('users as u', 'u.company_id', 'c.id')
      .where({ 'c.id': companyId, 'u.id': userId, 'c.status': 'active', 'u.status': 'active' })
      .whereNull('c.deleted_at').whereNull('u.deleted_at').first('c.id')
      || await findSuspendedCompanyAccess(this.db, companyId, userId);
  }

  async findById(id: string) {
    return this.query().where({ id }).first();
  }

  async changeStatus(id: string, status: 'active' | 'inactive' | 'suspended') {
    return this.db.transaction(async (trx) => {
      const company = await trx('companies').where({ id }).whereNull('deleted_at').forUpdate().first('id');
      if (!company) throw new HTTP404Error({ message: 'Company not found' });
      if (status !== 'active') {
        const administrator = await trx('users').where({ company_id: id, role: 'superadmin' })
          .whereNull('deleted_at').first('id');
        if (administrator) throw new HTTP400Error({ message: 'Cannot disable a company containing a superadmin' });
      }
      const [updated] = await trx('companies').where({ id })
        .update({ status, updated_at: trx.fn.now() }).returning('*');
      await trx('users').where({ company_id: id }).whereNull('deleted_at')
        .update({ status, updated_at: trx.fn.now() });
      return updated;
    });
  }

  async findAll(conditions: any = {}) {
    return this.query().where(conditions).whereNull('deleted_at');
  }

  async findByApiKey(apiKey: string) {
    return this.query().where({ api_key: apiKey, status: 'active' }).first();
  }

  async findByEmail(email: string) {
    return this.query().where({ email }).first();
  }

  async getCompanyDetails(domain_name: string) {
    // Public login branding must resolve registered white-label domains and expose no credentials.
    const domains = await this.db('company_domains').where({ domain_name }).limit(2)
      .select('company_id', 'status', 'ssl_status');
    const columns = ['id', 'name', 'logo', 'domain'];
    if (domains.length) {
      if (domains.length !== 1 || domains[0].status !== 'active' || domains[0].ssl_status !== 'active') return undefined;
      return await this.query().where({ id: domains[0].company_id, status: 'active' }).whereNull('deleted_at')
        .select(columns).first() || await findSuspendedCompanyLoginBranding(this.db, domains[0].company_id);
    }
    // Preserve legacy company-domain lookups when no domain registration exists.
    const companies = await this.query().where({ domain: domain_name, status: 'active' }).whereNull('deleted_at')
      .select(columns).limit(2);
    return companies.length === 1 ? companies[0] : undefined;
  }

  async getUserStats(userId: string) {
    return this.query()
      .select(
        // campaigns
        this.query().from('campaigns').count('*').where('user_id', userId).as('campaigns_count'),

        // this.query().from("users").where('user_id' , userId).as("user_details"),

        // contact_lists
        this.query().from('contacts').count('*').where('user_id', userId).as('contacts_count'),

        // contact_lists
        this.query().from('contact_lists').count('*').where('user_id', userId).as('contact_lists_count'),

        // messages - SENT
        this.query().from('messages').count('*').where('user_id', userId).andWhere('status', 'sent').as('sent_count'),

        // messages - FAILED
        this.query()
          .from('messages')
          .count('*')
          .where('user_id', userId)
          .andWhere('status', 'failed')
          .as('failed_count'),

        // messages - DELIVERED
        this.query()
          .from('messages')
          .count('*')
          .where('user_id', userId)
          .andWhere('status', 'delivered')
          .as('delivered_count'),

        // messages - SENT
        this.query()
          .from('messages')
          .count('*')
          .where('user_id', userId)
          .andWhere('type', 'template')
          .as('message_template_count'),

        this.query().from('messages').countDistinct('to_phone').where('user_id', userId).as('unique_contacts_count'),

        // templates
        this.query()
          .from('templates')
          .count('*')
          .where('user_id', (qb: any) => {
            qb.select('user_id').from('users').where('user_id', userId).limit(1);
          })
          .as('templates_count'),
      )
      .first()
      .then((res: any) => ({
        ...res,
        total_messages: Number(res.sent_count) + Number(res.failed_count) + Number(res.delivered_count),
      }));
  }

  async userDetails(userId: string) {

  }

  async updateCreditBalance(companyId: string, amount: number) {
    return this.query().where({ id: companyId }).increment('credit_balance', amount).returning('*');
  }

  //   const page = parseInt(filters?.page) || 1;
  // const limit = parseInt(filters?.limit) || 10;
  // const offset = (page - 1) * limit;

  // let query = this.query()
  //   .where({ company_id: companyId });

  // // Apply type filter only when type is not "all"
  // if (filters?.type && filters.type.toLowerCase() !== 'all') {
  //   query = query.andWhere({ type: filters.type });
  // }

  // // Get total count
  // const totalResult = await query
  //   .clone()
  //   .count('* as total')
  //   .first();

  // const total = Number(totalResult?.total || 0);

  // // Get paginated data
  // const data = await query
  //   .orderBy('created_at', 'desc')
  //   .limit(limit)
  //   .offset(offset);

  // return {
  //   data,
  //   pagination: {
  //     page,
  //     limit,
  //     total,
  //     totalPages: Math.ceil(total / limit),
  //     hasNextPage: page < Math.ceil(total / limit),
  //     hasPreviousPage: page > 1,
  //   },
  // };

  // async findCompanies(companyId:string,status:any){
  //   return this.query()
  //   .where({status:status})
  //   .whereNot({id:companyId})
  //   .whereNull('deleted_at');
  // }

  async findCompanies(filters: any) {
    console.log("Hello")
    const page = parseInt(filters?.page) || 1;
    const limit = parseInt(filters?.limit) || 10;
    const offset = (page - 1) * limit;

    console.log("Filters:", filters);

    let query = this.query()
      .whereNull("deleted_at");

    // Filter by status only if status is provided and not "all"
    if (
      filters?.status &&
      filters.status.toLowerCase() !== "all"
    ) {
      query = query.where("status", filters.status);
    }

    // Total companies
    const totalResult = await query
      .clone()
      .count("* as total")
      .first();

    const total = Number(totalResult?.total || 0);

    // Get companies
    const data = await query
      .clone()
      .orderBy("created_at", "desc")
      .limit(limit)
      .offset(offset);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page < Math.ceil(total / limit),
        hasPreviousPage: page > 1,
      },
    };
  }

  // async getDashboardStats(companyId: string,userId?:string,role?:string) {
  //   console.log("Fetching dashboard stats for companyId:", companyId); // Debug log
  //   return this.query()
  //     .select(
  //       // campaigns
  //       this.query().from('campaigns').count('*').where('company_id', companyId).as('campaigns_count'),

  //       //chatbots
  //       this.query().from("chat_bot").count("*").where("user_id",userId).as("chatbot_count"),

  //       // contacts
  //       this.query().from('contacts').count('*').where('company_id', companyId).as('contacts_count'),

  //       // contact_lists
  //       this.query().from('contact_lists').count('*').where('company_id', companyId).as('contact_lists_count'),

  //       // users
  //       this.query().from('users').count('*').where('company_id', companyId).as('users_count'),

  //       // Tags
  //       this.query().from('contact_tags').count('*').where('company_id', companyId).as('contact_tags_count'),

  //       // messages - SENT
  //       this.query()
  //         .from('messages')
  //         .count('*')
  //         .where('company_id', companyId)
  //         .andWhere('status', 'sent')
  //         .as('sent_count'),

  //       // messages - FAILED
  //       this.query()
  //         .from('messages')
  //         .count('*')
  //         .where('company_id', companyId)
  //         .andWhere('status', 'failed')
  //         .as('failed_count'),

  //       // messages - DELIVERED
  //       this.query()
  //         .from('messages')
  //         .count('*')
  //         .where('company_id', companyId)
  //         .andWhere('status', 'delivered')
  //         .as('delivered_count'),

  //       // template messages
  //       this.query()
  //         .from('messages')
  //         .count('*')
  //         .where('company_id', companyId)
  //         .andWhere('type', 'template')
  //         .as('message_template_count'),

  //       // unique contacts (distinct phone)
  //       this.query()
  //         .from('messages')
  //         .countDistinct('to_phone')
  //         .where('company_id', companyId)
  //         .as('unique_contacts_count'),

  //       // templates
  //       this.query().from('templates').count('*').where('company_id', companyId).as('templates_count'),
  //     )
  //     .first()
  //     .then((res: any) => ({
  //       ...res,
  //       total_messages: Number(res.sent_count) + Number(res.failed_count) + Number(res.delivered_count),
  //     }));
  // }

  async getDashboardStats(companyId?: string, userId?: string, role?: string) {
    const isSuperAdmin = role === 'superadmin';

    // 🔐 Safety: if NOT superadmin, companyId must exist
    if (!isSuperAdmin && !companyId) {
      throw new Error("company_id is required for non-superadmin users");
    }

    const applyCompanyFilter = (query: any) => {
      if (!isSuperAdmin) {
        query.where('company_id', companyId);
      }
      return query;
    };

    return this.query()
      .select(
        // campaigns
        applyCompanyFilter(
          this.query().from('campaigns').count('*')
        ).as('campaigns_count'),

        // chatbots
        this.query()
          .from("chat_bot")
          .modify((q: any) => {
            if (!isSuperAdmin) {
              q.where("user_id", userId); // or company आधारित भी कर सकते हो
            }
          })
          .count("*")
          .as("chatbot_count"),

        // contacts
        applyCompanyFilter(
          this.query().from('contacts').count('*')
        ).as('contacts_count'),

        // contact_lists
        applyCompanyFilter(
          this.query().from('contact_lists').count('*')
        ).as('contact_lists_count'),

        // users
        applyCompanyFilter(
          this.query().from('users').count('*')
        ).as('users_count'),

        // tags
        applyCompanyFilter(
          this.query().from('contact_tags').count('*')
        ).as('contact_tags_count'),

        // sent
        applyCompanyFilter(
          this.query().from('messages').count('*').where('status', 'sent')
        ).as('sent_count'),

        // failed
        applyCompanyFilter(
          this.query().from('messages').count('*').where('status', 'failed')
        ).as('failed_count'),

        // delivered
        applyCompanyFilter(
          this.query().from('messages').count('*').where('status', 'delivered')
        ).as('delivered_count'),

        // template messages
        applyCompanyFilter(
          this.query().from('messages').count('*').where('type', 'template')
        ).as('message_template_count'),

        // unique contacts
        applyCompanyFilter(
          this.query().from('messages').countDistinct('to_phone')
        ).as('unique_contacts_count'),

        // templates
        applyCompanyFilter(
          this.query().from('templates').count('*')
        ).as('templates_count'),
      )
      .first()
      .then((res: any) => ({
        ...res,
        total_messages:
          Number(res.sent_count) +
          Number(res.failed_count) +
          Number(res.delivered_count),
      }));
  }

}

export default new CompanyModel();
