import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createTeamDmSchema, sendTeamChatMessageSchema, teamChatPageSchema } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { teamChatService } from "../services/team-chat.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

const roomPrefix = "/companies/:companyId/team-chat";
const uuid = z.uuid();
function resourceId(value: unknown) {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw badRequest("Invalid resource ID");
  return parsed.data;
}

export function teamChatRoutes(db: Db, service = teamChatService(db)) {
  const router = Router();
  // Nonmatching requests must not be intercepted by this router.
  router.use(roomPrefix, (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });

  function context(req: Request) {
    assertAuthenticated(req);
    assertBoard(req);
    const { source, userId } = req.actor;
    if (!userId || (source !== "session" && source !== "cloud_tenant")) {
      throw forbidden("A signed-in person is required for Team Chat");
    }
    const companyId = resourceId(req.params.companyId);
    assertCompanyAccess(req, companyId);
    return { companyId, userId };
  }

  router.get("/companies/:companyId/team-chat/contacts", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.contacts(companyId, userId));
  });

  router.get("/companies/:companyId/team-chat/rooms", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.rooms(companyId, userId));
  });

  router.post("/companies/:companyId/team-chat/dms", validate(createTeamDmSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.openDm(companyId, userId, req.body.recipientUserId));
  });

  router.get("/companies/:companyId/team-chat/rooms/:roomId/messages", async (req, res) => {
    const { companyId, userId } = context(req);
    const query = teamChatPageSchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid message cursor");
    res.json(await service.messages(companyId, resourceId(req.params.roomId), userId, query.data.before));
  });

  router.post("/companies/:companyId/team-chat/rooms/:roomId/messages", validate(sendTeamChatMessageSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.send(companyId, resourceId(req.params.roomId), userId, req.body.body, req.body.clientId));
  });

  return router;
}
