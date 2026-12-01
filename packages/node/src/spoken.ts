import type { RouteName } from "@invincible/core";

/*
 * A device others speak through: one that was given `team` (core's TEAM_SCOPE), as an app's server is, where whoever runs
 * as that server's user has its key. It is a device of yours to the node, and not you: it talks to your agents and gives
 * them work, in chats and rooms of its own, and of yours it reads and changes nothing. So it may call what is listed here
 * and nothing else, whatever scopes it was given beside: a route added later is refused to it until it is listed. The test
 * (device-words.e2e.test.ts) holds each route to this.
 */
export const SPOKEN_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>([
  "whoami",
  // Your agent, in chats begun on it (the server holds each to those: ownWords).
  "chat", "uploadAttachment", "attachmentFile", "conversations", "conversation", "seeConversation", "updateConversation", "deleteConversation",
  "turns", "attachTurn", "stopTurn", "steerTurn", "queueMessage", "editQueued", "removeQueued", "sendQueued", "resumeQueue", "askAside", "bringBack",
  // Your agents, in rooms of its own, and the work it gives them.
  "team", "directAgent", "teamRoom", "postTeamMessage", "teamReplies", "stopTeamReplies", "giveTeamTask", "teamGiven",
  // That something waits for you, by its ids.
  "waits",
]);
