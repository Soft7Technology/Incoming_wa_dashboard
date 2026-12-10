import { withAssignedInboxPermissions } from './contactAssignment.service';
import { Knex } from 'knex';
import UserModel from '../models/user.model';
import CompanyModel from '../models/company.model';
import HTTP400Error from '@surefy/exceptions/HTTP400Error';
import HTTP401Error from '@surefy/exceptions/HTTP401Error';
import * as bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import sendEmail from '../utils';
import passwordResetModel from '../models/passwordReset.model';
import userPlansModel from '../models/userPlans.model';
import crypto from 'crypto';
import userTeamModel from '../models/team.model';
import db from '@surefy/database';
import companyDomainModel from '../models/companyDomain.model';
import { assertStrongPassword } from '../utils/passwordPolicy';
import subscriptionModel from '../models/subscription.model';
import { newTrialDays } from '../utils/freeTrialPolicy';
import { findSuspendedCompanyAccess } from '@surefy/utils/companySuspensionAccess';

interface LoginCredentials {
  identifier: string; // email or phone
  password: string;
  hostname?: string;
  domain?: string;
  domain_name?: string;
}

interface JWTPayload {
  userId: string;
  email?: string;
  phone?: string;
  role: string;
  companyId?: string;
  ownerId?: string;
  purpose?: string;
  impersonatedBy?: string;
  impersonationSessionId?: string;
}

class AuthService {
  private JWT_SECRET: string;
  private JWT_EXPIRES_IN: string;

  constructor() {
    this.JWT_SECRET = process.env.JWT_SECRET || '1234';
    this.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
  }

  /**
   * Login with email or phone number
   */
  async login(credentials: LoginCredentials, ipAddress: string) {
    const { identifier, password, domain, domain_name, hostname } = credentials;

    if (!identifier || !password) {
      throw new HTTP400Error({ message: 'Identifier and password are required' });
    }

    let resolvedDomain = domain || domain_name || hostname || '';

    // Find user by email or phone
    const user = await UserModel.findByEmailOrPhone(identifier);

    if (!user) {
      throw new HTTP401Error({ message: 'Invalid credentials' });
    }

    // // Check if user is active
    if (user.status === 'suspended') {
      throw new HTTP401Error({ message: 'Your Account is suspended' });
    }

    // Verify password
    const isPasswordValid = typeof user.password === 'string' && await bcrypt.compare(password, user.password);

    if (!isPasswordValid) {
      throw new HTTP401Error({ message: 'Invalid credentials' });
    }

    return this.createSession(user, ipAddress, resolvedDomain);
  }

  /** Internal session issuer. Call only after independently verifying authentication. */
  async createSession(user: any, ipAddress: string, resolvedDomain = '', impersonation?: { actorId: string; sessionId: string }) {
    if (impersonation && !process.env.JWT_SECRET) throw new Error('JWT_SECRET must be configured for delegated login');
    if (user.deleted_at || user.status !== 'active') {
      throw new HTTP401Error({ message: 'Your account is not active. Please contact your administrator.' });
    }
    // Get company details if user has company_id
    let company = null;
    if (user.company_id) {
      company = await CompanyModel.findById(user.company_id);
      if (user.role !== 'superadmin' && (!company || company.deleted_at ||
          (company.status !== 'active' && !await findSuspendedCompanyAccess(db, user.company_id, user.id)))) {
        throw new HTTP401Error({ message: 'Your company is not active. Please contact your administrator.' });
      }
    }

    // Look up company domain if resolvedDomain is missing
    if (!resolvedDomain && user.company_id) {
      try {
        const domainRow = await companyDomainModel.findDefaultLoginDomain(user);
        if (domainRow?.domain_name) {
          resolvedDomain = domainRow.domain_name;
        }
      } catch { /* ignore */ }
    }

    // Get active plan status from user_plans table
    const activePlan = await userPlansModel.getUserPlan(user.id);

    // Look up team invite permissions — if this user was invited as a team member,
    // their allowed nav keys are stored in user_team.permission
    let teamPermissions: string[] = [];
    let ownerId: string = user.id; // default: own data
    try {
      const teamRow = await userTeamModel.findOne({ email: user.email, company_id: user.company_id, invite_status: 'accepted' });
      if (teamRow) {
        const perm = teamRow.permission;
        // Handle both flat array ["dashboard","inbox"] and legacy {nav:[...]} shape
        if (Array.isArray(perm)) {
          teamPermissions = perm.map((p: string) => p.toLowerCase());
        } else if (Array.isArray(perm?.nav)) {
          teamPermissions = perm.nav.map((p: string) => p.toLowerCase());
        }
        // The inviter's userId — team member sees inviter's data
        ownerId = teamRow.invite_sent_by;
      }
    } catch { /* ignore — not a team member */ }

    // If the user has assigned contacts, automatically grant contacts navigation permission
    try {
      const assignedContactsCount = await db('contacts')
        .where({ user_id: ownerId, company_id: user.company_id })
        .whereRaw('assigned_to @> ARRAY[?]::uuid[]', [user.id])
        .whereNull('deleted_at')
        .count('* as count')
        .first();
      const hasAssignedContacts = parseInt(String(assignedContactsCount?.count || 0)) > 0;
      teamPermissions = withAssignedInboxPermissions(teamPermissions, hasAssignedContacts);
    } catch (err) {
      console.error("Error checking assigned contacts for permissions:", err);
    }

    // Update last login
    if (!impersonation) await UserModel.updateLastLogin(user.id, ipAddress);

    // Generate JWT token — include ownerId so all queries use inviter's data
    const token = this.generateToken({
      userId: user.id,
      email: user.email,
      phone: user.phone,
      role: user.role,
      companyId: user.company_id,
      ownerId,
      ...(impersonation ? { purpose: 'superadmin-impersonation', impersonatedBy: impersonation.actorId,
        impersonationSessionId: impersonation.sessionId } : {}),
    }, impersonation ? '15m' : this.JWT_EXPIRES_IN);

    // Remove password from response
    const { password: _, ...userWithoutPassword } = user;
    // Delegation returns only dashboard profile fields, never stored integration credentials.
    const sessionUser = impersonation ? Object.fromEntries(
      ['id', 'company_id', 'name', 'email', 'phone', 'role', 'status', 'assigned_plan', 'created_at', 'updated_at', 'last_login_at']
        .map(key => [key, userWithoutPassword[key]]),
    ) : userWithoutPassword;
    const sessionCompany = impersonation && company ? Object.fromEntries(
      ['id', 'name', 'email', 'phone', 'domain', 'status'].map(key => [key, company[key]]),
    ) : company;

    const domainName = resolvedDomain || null;
    const domainInfo = domainName ? { hostname: domainName, domain: domainName, domain_name: domainName, website_domain: domainName } : { hostname: null };

    return {
      data: {
        ...sessionUser,
        has_password: typeof user.password === 'string' && user.password.length > 0,
        plan_active: activePlan ? activePlan.active : false,
        plan_name: activePlan ? activePlan.plan_name : null,
        plan_start_date: activePlan ? activePlan.start_date : null,
        plan_end_date: activePlan ? activePlan.end_date : null,
        // Include team permissions — empty array means no restriction (owner/admin)
        permissions: teamPermissions,
        owner_id: ownerId,
        ...domainInfo,
      },
      company: sessionCompany,
      token,
      expiresIn: impersonation ? '15m' : this.JWT_EXPIRES_IN,
      ...(impersonation ? { impersonation: { actor_id: impersonation.actorId, session_id: impersonation.sessionId, expires_in: 900 } } : {}),
      ...domainInfo,
    };
  }

  async sendOtp(email: string, otp: string) {
    // Generate OTP
    const existUser = await UserModel.findByEmail(email);
    if (!existUser) {
      throw new HTTP400Error({ message: 'User with this email does not exist' });
    }

    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');

    // Save OTP to database with expiration (e.g., 10 minutes)
    // await passwordResetModel.create(existUser.id, { otp, expiresAt: new Date(Date.now() + 10 * 60 * 1000), email });

    await passwordResetModel.create({
      user_id: existUser.id,
      otp_hash: otpHash,
      expires_at: new Date(Date.now() + 10 * 60 * 1000),
      email: email,
    });

    // Send OTP via email (implement your email service)
    await sendEmail(email, 'Your Password Reset OTP', `Your OTP is: ${otp}`);
    return { message: 'OTP sent to email' };
  }

  async verifyOtp(otp: string,email: string, ) {
    const record = await passwordResetModel.findLatestByEmail(email);

    if (!record) {
      throw new HTTP400Error({ message: 'Invalid request' });
    }

    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');

    if (otpHash !== record.otp_hash) {
      throw new HTTP400Error({ message: 'Invalid OTP' });
    }

    if (record.expires_at < new Date()) {
      throw new HTTP400Error({ message: 'OTP expired' });
    }

    // ✅ Mark verified
    await passwordResetModel.update(record.id, { verified: true });

    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET is not defined');
    }

    // ✅ Generate reset token
    const resetToken = jwt.sign({ userId: record.user_id }, process.env.JWT_SECRET, { expiresIn: '10m' });

    return { resetToken };
  }


    /**
   * Register new user (company role)
   */
  async registerUser(data: {
    name: string;
    email?: string;
    phone?: string;
    company_id?: string;
    password: string;
    role: string;
    hostname?: string;
    domain_name?: string;
  }) {
    const { name, email, phone, company_id, password, hostname, domain_name } = data;


    // Validate
    if (!email && !phone) {
      throw new HTTP400Error({ message: 'Either email or phone is required' });
    }

    // Check existing
    if (email) {
      const existingUser = await UserModel.findByEmail(email);
      if (existingUser) {
        throw new HTTP400Error({ message: 'Email already registered' });
      }
    }

    if (phone) {
      const existingUser = await UserModel.findByPhone(phone);
      if (existingUser) {
        throw new HTTP400Error({ message: 'Phone number already registered' });
      }
    }


    // Hash password
    const hashedPassword = await this.hashPassword(password);

    // Create user
    const user = await UserModel.create({
      name,
      email,
      phone,
      company_id,
      password: hashedPassword,
      domain_name:domain_name,
      role: data.role,
      status: 'active'
    });

    console.log("Domain register",company_id)

    // const registerDomain = await companyDomainModel.create({
    //   company_id,
    //   user_id:user.id,
    //   hostname: 'admin.soft7.in',
    //   domain_name: 'admin.soft7.in',
    //   domain_type:'default',
    //   status:"active",
    //   ssl_status:"active"
    // })

    // Remove password from response
    const { password: _, ...userWithoutPassword } = user;

    return {
      ...userWithoutPassword,
    };
  }

  /**
   * Register new user (company role)
   */
  async register(data: {
    name: string;
    email?: string;
    phone?: string;
    company_id?: string;
    password: string;
    role: string;
    hostname?: string;
    domain?: string;
  }, trx?: Knex.Transaction) {
    const { name, email, phone, company_id, password, hostname, domain } = data;
    const targetHostname = hostname || domain;



    // Validate
    if (!email && !phone) {
      throw new HTTP400Error({ message: 'Either email or phone is required' });
    }

    // Check existing
    if (email) {
      const existingUser = await (trx ? trx('users').where({ email }).whereNull('deleted_at').first() : UserModel.findByEmail(email));
      if (existingUser) {
        throw new HTTP400Error({ message: 'Email already registered' });
      }
    }

    if (phone) {
      const existingUser = await (trx ? trx('users').where({ phone }).whereNull('deleted_at').first() : UserModel.findByPhone(phone));
      if (existingUser) {
        throw new HTTP400Error({ message: 'Phone number already registered' });
      }
    }


    // Hash password
    const hashedPassword = await this.hashPassword(password);

    // Create user
    const user = await UserModel.create({
      name,
      email,
      phone,
      company_id,
      password: hashedPassword,
      role: data.role,
      status: 'active'
    }, trx);

    console.log("Domain register",company_id)

    const registerDomain = await companyDomainModel.create({
      company_id,
      user_id:user.id,
      hostname: 'admin.soft7.in',
      domain_name: 'admin.soft7.in',
      domain_type:'',
      status:"active",
      ssl_status:"active"
    }, trx)

    // Remove password from response
    const { password: _, ...userWithoutPassword } = user;

    const regDomain = hostname || domain || registerDomain?.hostname || registerDomain?.domain_name || null;
    return {
      ...userWithoutPassword,
      hostname: regDomain,
      ...(regDomain ? { domain: regDomain, domain_name: regDomain, website_domain: regDomain } : {})
    };
  }

  /**
   * Create admin or superadmin user (restricted)
   */
  async createAdminUser(
    data: {
      name: string;
      email?: string;
      phone?: string;
      password: string;
      role: 'admin' | 'superadmin';
      company_id?: string;
      trial_days?: 3 | 7 | 10;
    },
    createdBy: string,
    creatorRole: string,
  ) {
    // Only superadmin can create other admins
    if (creatorRole !== 'superadmin') {
      throw new HTTP401Error({ message: 'Unauthorized to create admin users' });
    }

    const { name, email, phone, password, role, company_id } = data;
    if (role === 'admin' && !company_id) throw new HTTP400Error({ message: 'company_id is required when creating an admin with a free trial' });
    const trialDays = newTrialDays(data.trial_days);

    // Validate at least email or phone is provided
    if (!email && !phone) {
      throw new HTTP400Error({ message: 'Either email or phone is required' });
    }

    // Check if user already exists
    if (email) {
      const existingUser = await UserModel.findByEmail(email);
      if (existingUser) {
        throw new HTTP400Error({ message: 'Email already registered' });
      }
    }

    if (phone) {
      const existingUser = await UserModel.findByPhone(phone);
      if (existingUser) {
        throw new HTTP400Error({ message: 'Phone number already registered' });
      }
    }

    // Hash password
    const hashedPassword = await this.hashPassword(password);

    // Create user
    return db.transaction(async trx => {
      const user = await UserModel.create({
        name, email, phone, password: hashedPassword, role, company_id, status: 'active',
      }, trx);
      const trial = role === 'admin' ? await subscriptionModel.createFreePlan(user.id, company_id!, trx, trialDays) : null;
      const { password: _, ...userWithoutPassword } = user;
      return { ...userWithoutPassword, ...(trial ? { assigned_plan: trial.user_plan.id, freePlan: trial } : {}) };
    });
  }

  /**
   * Verify JWT token
   */
  verifyToken(token: string): JWTPayload {
    try {
      return jwt.verify(token, this.JWT_SECRET) as JWTPayload;
    } catch (error) {
      throw new HTTP401Error({ message: 'Invalid or expired token' });
    }
  }

  /**
   * Generate JWT token
   */
  private generateToken(payload: JWTPayload, expiresIn = this.JWT_EXPIRES_IN): string {
    return jwt.sign(payload, this.JWT_SECRET, {
      expiresIn,
    } as jwt.SignOptions);
  }

  /**
   * Hash password
   */
  async hashPassword(password: string): Promise<string> {
    assertStrongPassword(password);
    const saltRounds = 10;
    return bcrypt.hash(password, saltRounds);
  }

  /**
   * Change password
   */
  async changePassword(userId: string, newPassword: string) {
    const user = await UserModel.findById(userId);

    if (!user) {
      throw new HTTP400Error({ message: 'User not found' });
    }

    // // Verify current password
    // const isPasswordValid = await bcrypt.compare(currentPassword, user.password);

    // if (!isPasswordValid) {
    //   throw new HTTP401Error({ message: 'Current password is incorrect' });
    // }

    // Hash new password
    const hashedPassword = await this.hashPassword(newPassword);

    // Update password
    await UserModel.changePassword(userId, hashedPassword);

    return { message: 'Password changed successfully' };
  }

  /**
   * Get user profile
   */
  async getProfile(userId: string) {
    const user = await UserModel.findById(userId);

    if (!user) {
      throw new HTTP400Error({ message: 'User not found' });
    }

    // Get company details if user has company_id
    let company = null;
    if (user.company_id) {
      company = await CompanyModel.findById(user.company_id);
    }

    // Remove password from response
    const { password: _, ...userWithoutPassword } = user;

    return {
      user: userWithoutPassword,
      company,
    };
  }

  async resetPassword(token: string, newPassword: string) {
    let decoded;
    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET is not defined');
    }

    try {
      decoded = jwt.verify(token, this.JWT_SECRET);
    } catch {
      throw new HTTP400Error({ message: 'Invalid or expired token' });
    }

    if (typeof decoded !== 'string' && decoded.purpose === 'superadmin-impersonation') {
      throw new HTTP400Error({ message: 'A delegated session cannot reset a password' });
    }
    const { userId }:any = decoded;

    const hashedPassword = await this.hashPassword(newPassword);

    await UserModel.update(userId, { password: hashedPassword });

    // cleanup
    await passwordResetModel.deleteByUserId(userId);

    return { message: 'Password reset successful' };
  }
}

export default new AuthService();
