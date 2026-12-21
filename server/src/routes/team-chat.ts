import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createTeamChatRoomSchema, createTeamDmSchema, markTeamChatReadSchema, sendTeamChatMessageSchema, teamChatPageSchema, teamChatRoomMemberSchema, teamChatUserIdSchema } from "@paperclipai/shared";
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
    const recipientUserIds = req.body.recipientUserIds ?? [req.body.recipientUserId];
    res.json(await service.openDm(companyId, userId, recipientUserIds));
  });

  router.get("/companies/:companyId/team-chat/rooms/:roomId/messages", async (req, res) => {
    const { companyId, userId } = context(req);
    const query = teamChatPageSchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid message cursor");
    res.json(await service.messages(companyId, resourceId(req.params.roomId), userId, query.data.before));
  });

  router.post("/companies/:companyId/team-chat/rooms/:roomId/messages", validate(sendTeamChatMessageSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.send(companyId, resourceId(req.params.roomId), userId, req.body.body, req.body.clientId, req.body.mentionUserIds));
  });

  router.post("/companies/:companyId/team-chat/rooms/:roomId/read", validate(markTeamChatReadSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.markRead(companyId, resourceId(req.params.roomId), userId, req.body.throughMessageId));
  });

  router.get("/companies/:companyId/team-chat/attention", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.attention(companyId, userId));
  });


  router.post("/companies/:companyId/team-chat/rooms", validate(createTeamChatRoomSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.status(201).json(await service.createRoom(companyId, userId, req.body));
  });

  router.get("/companies/:companyId/team-chat/channels", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.discover(companyId, userId));
  });

  router.post("/companies/:companyId/team-chat/rooms/:roomId/join", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.join(companyId, resourceId(req.params.roomId), userId));
  });

  router.get("/companies/:companyId/team-chat/rooms/:roomId/members", async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.members(companyId, resourceId(req.params.roomId), userId));
  });

  router.post("/companies/:companyId/team-chat/rooms/:roomId/members", validate(teamChatRoomMemberSchema), async (req, res) => {
    const { companyId, userId } = context(req);
    res.json(await service.addMember(companyId, resourceId(req.params.roomId), userId, req.body.userId));
  });

  router.delete("/companies/:companyId/team-chat/rooms/:roomId/members/:targetUserId", async (req, res) => {
    const { companyId, userId } = context(req);
    const target = teamChatUserIdSchema.safeParse(req.params.targetUserId);
    if (!target.success) throw badRequest("Invalid member ID");
    res.json(await service.removeMember(companyId, resourceId(req.params.roomId), userId, target.data));
  });

  return router;
}
