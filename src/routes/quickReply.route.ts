import { Router } from 'express';
import controller from '../app/http/controllers/quickReply.controller';

const route = Router();
// Mounted behind the dashboard JWT middleware. Ownership comes only from authentication.
route.get('/', controller.list);
route.get('/:id', controller.get);
route.post('/', controller.create);
route.patch('/:id', controller.update);
route.delete('/:id', controller.remove);
export default route;
