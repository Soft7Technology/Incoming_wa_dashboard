import operations from '../app/http/controllers/superAdminOperations.controller';
import { activityFeed, auditFeed, logOptions } from '../app/http/controllers/superAdminLogs.controller';
import { Router } from 'express';
import { jwtAuthMiddleware } from '@surefy/middleware/jwtAuth.middleware';
import controller from '../app/http/controllers/superAdmin.controller';
import userPlans from '../app/http/controllers/superAdminUserPlan.controller';
import pricing from '../app/http/controllers/platformPricing.controller';
import catalog from '../app/http/controllers/planCatalog.controller';
import wallet from '../app/http/controllers/platformWallet.controller';
import { issueSuperAdminLogin } from '../app/http/controllers/superAdminLogin.controller';

const SuperAdminRoute = Router();
// Every route checks the actor's live database role. API keys cannot enter this group.
SuperAdminRoute.use(jwtAuthMiddleware, controller.authorize);
SuperAdminRoute.get('/log-filter-options', logOptions);
SuperAdminRoute.get('/activity-logs', activityFeed());
SuperAdminRoute.get('/activity-logs/summary', activityFeed(undefined, true));
SuperAdminRoute.get('/audit-logs', auditFeed);
SuperAdminRoute.get('/users/:userId/activity-logs', activityFeed());
SuperAdminRoute.get('/users/:userId/activity-logs/summary', activityFeed(undefined, true));
SuperAdminRoute.get('/users/:userId/contacts/activity-logs', activityFeed('CONTACT'));
SuperAdminRoute.get('/users/:userId/campaigns/activity-logs', activityFeed('CAMPAIGN'));
SuperAdminRoute.get('/users/:userId/api-logs', activityFeed('API_REQUEST'));
SuperAdminRoute.get('/users/:userId/audit-logs', auditFeed);
SuperAdminRoute.post('/users/login-as', issueSuperAdminLogin);
SuperAdminRoute.get('/users/:userId/activities', controller.userActivities);
SuperAdminRoute.get('/users/:userId/activity', controller.userActivities);
SuperAdminRoute.get('/wallet', wallet.balance);
SuperAdminRoute.get('/wallet/timeline', wallet.timeline);
SuperAdminRoute.get('/wallet/transactions', wallet.transactions);
SuperAdminRoute.get('/billing/platform-fees', pricing.get);
SuperAdminRoute.put('/billing/platform-fees', pricing.update);
SuperAdminRoute.get('/billing/features', catalog.features);
SuperAdminRoute.post('/billing/features', catalog.createFeature);
SuperAdminRoute.get('/billing/addons', pricing.allAddons);
SuperAdminRoute.post('/billing/addons', catalog.createAddon);
SuperAdminRoute.patch('/billing/addons/:id', pricing.updateAddon);
SuperAdminRoute.delete('/billing/addons/:id', catalog.disableAddon);
SuperAdminRoute.get('/available-plans', userPlans.availableForCompany);
SuperAdminRoute.get('/overview', controller.overview);
SuperAdminRoute.get('/companies', controller.companies);
SuperAdminRoute.post('/companies', controller.createCompany);
// SuperAdminRoute.get()
SuperAdminRoute.get('/companies/:companyId/overview', controller.companyOverview);
SuperAdminRoute.get('/companies/:companyId/activity', controller.collection('activities'));
SuperAdminRoute.get('/companies/:companyId/subscription-plans', operations.companyList('plans'));
SuperAdminRoute.get('/companies/:companyId/active-plans', operations.companyList('active_plans'));
SuperAdminRoute.get('/companies/:companyId/messages', controller.collection('messages'));
SuperAdminRoute.get('/companies/:companyId/campaign', controller.collection('campaigns'));
SuperAdminRoute.get('/companies/:companyId', controller.company);
SuperAdminRoute.get('/users/:userId', controller.userDetails);
SuperAdminRoute.get('/companies/:companyId/users/:userId', controller.userDetails);
SuperAdminRoute.patch('/companies/:companyId', controller.updateCompany);
SuperAdminRoute.patch('/companies/:companyId/status', controller.companyStatus);
SuperAdminRoute.delete('/companies/:companyId', controller.deleteCompany);
SuperAdminRoute.patch('/companies/:companyId/users/:userId', controller.updateUser);
SuperAdminRoute.patch('/companies/:companyId/users/:userId/status', controller.userStatus);
SuperAdminRoute.get('/companies/:companyId/users/:userId/available-plans', userPlans.available);
SuperAdminRoute.post('/companies/:companyId/users/:userId/plans', userPlans.assign);
SuperAdminRoute.get('/companies/:companyId/users/:userId/plans/:userPlanId', userPlans.details);
SuperAdminRoute.patch('/companies/:companyId/users/:userId/plans/:userPlanId/status', userPlans.changeStatus);
SuperAdminRoute.post('/companies/:companyId/credits', controller.addCredit);

for (const resource of ['users', 'domains', 'activities', 'credits', 'audit'] as const) {
  SuperAdminRoute.get(`/${resource}`, controller.collection(resource));
  SuperAdminRoute.get(`/companies/:companyId/${resource}`, controller.collection(resource));
}
SuperAdminRoute.get('/subscriptions/revenue', operations.revenue());
SuperAdminRoute.get('/subscriptions/revenue/companies', operations.revenue(true));
SuperAdminRoute.get('/subscriptions', operations.list('subscriptions'));
SuperAdminRoute.get('/subscription-plans', operations.list('plans'));
SuperAdminRoute.get('/payments', operations.list('payments'));
SuperAdminRoute.get('/tickets/forward', (req, res, next) => {
  // Express query is mutable in this project's Express 4 runtime.
  req.query.forwarded = 'true';
  next();
}, operations.list('tickets'));

SuperAdminRoute.get('/tickets', operations.list('tickets'));
SuperAdminRoute.get('/tickets/:ticketId/forward', operations.conversation);
SuperAdminRoute.get('/tickets/:ticketId/conversations', operations.conversation);
SuperAdminRoute.post('/tickets/:ticketId/forward', operations.changeTicket('forward'));
SuperAdminRoute.post('/tickets/:ticketId/forward/reply', operations.changeTicket('reply'));
SuperAdminRoute.patch('/tickets/:ticketId/status', operations.changeTicket('status'));

// Keep the short user paths after named company resources such as /users and /domains.
SuperAdminRoute.get('/companies/:companyId/:userId/activity', controller.userCollection('activities'));
SuperAdminRoute.get('/companies/:companyId/:userId/campaign', controller.userCollection('campaigns'));
SuperAdminRoute.get('/companies/:companyId/:userId/messages', controller.userCollection('messages'));
SuperAdminRoute.get('/companies/:companyId/:userId/overview', controller.userOverview);
SuperAdminRoute.get('/companies/:companyId/:userId/contacts', controller.userCollection('contacts'));
SuperAdminRoute.get('/companies/:companyId/:userId/active-plan', controller.userActivePlan);
SuperAdminRoute.get('/companies/:companyId/:userId', controller.userDetails);

export default SuperAdminRoute;
