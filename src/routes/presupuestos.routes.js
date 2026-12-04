import { Router } from 'express';
import {
  createPresupuesto,
  getPresupuestos,
  getPresupuestoDetalle,
  recotizarPresupuesto,
} from '../controllers/presupuestos.controller.js';
import { verifyJWT } from '../middleware/auth.js';

const router = Router();

router.post('/', verifyJWT, createPresupuesto);
router.get('/mios', verifyJWT, getPresupuestos);
router.get('/:id', verifyJWT, getPresupuestoDetalle);
router.post('/:id/recotizar', verifyJWT, recotizarPresupuesto);

export default router;
