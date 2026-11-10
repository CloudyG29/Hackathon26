import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../db';
import { describeDataLayerError } from '../errors';

const router = Router();

const routeCreateSchema = z.object({
    id: z.string().min(1).optional(),
    from_rank_id: z.string(),
    to_rank_id: z.string(),
    fare: z.number(),
    time_mins: z.number(),
    taxi_association: z.string().optional().default('Independent'),
});

// Create or update a route (edge)
router.put('/', async (req, res) => {
    if (!supabase) {
        return res.status(503).json({ error: 'Database not configured' });
    }

    const parsed = routeCreateSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid body', issues: parsed.error.issues });
    }

    // An upsert merges on the primary key, so the row needs one: without it the
    // live schema either rejects the write or generates an id the caller never
    // learns, and the block toggle below can never address the row again.
    const id = parsed.data.id ?? randomUUID();
    const { data, error } = await supabase
        .from('routes')
        .upsert({ ...parsed.data, id })
        .select('id');

    if (error) {
        const failure = describeDataLayerError(`${error.code ?? ''}: ${error.message}`);
        return res.status(failure.status).json({ error: failure.error, message: error.message });
    }

    res.json({ message: 'Route saved successfully', id: data?.[0]?.id ?? id });
});

// Toggle block status (road block / strike)
router.patch('/:id/block', async (req, res) => {
    if (!supabase) {
        return res.status(503).json({ error: 'Database not configured' });
    }

    const { id } = req.params;
    const is_blocked = req.body.is_blocked;

    if (typeof is_blocked !== 'boolean') {
        return res.status(400).json({ error: 'is_blocked must be a boolean' });
    }

    // select() echoes the updated row, which is how a missing id is detected:
    // an update that matches nothing still reports success otherwise.
    const { data, error } = await supabase
        .from('routes')
        .update({ is_blocked })
        .eq('id', id)
        .select('id');

    if (error) {
        const failure = describeDataLayerError(`${error.code ?? ''}: ${error.message}`);
        return res.status(failure.status).json({ error: failure.error, message: error.message });
    }

    if (!data || data.length === 0) {
        return res.status(404).json({ error: 'Route not found', message: `No route with id ${id}` });
    }

    res.json({ message: `Route block status updated to ${is_blocked}` });
});

export default router;