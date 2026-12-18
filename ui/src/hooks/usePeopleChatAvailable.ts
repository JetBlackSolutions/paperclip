import { useResolvedViewerId } from "@/hooks/useResolvedViewerId";

export function usePeopleChatAvailable() {
  const { userId } = useResolvedViewerId();
  return Boolean(userId && userId !== "local-board");
}
