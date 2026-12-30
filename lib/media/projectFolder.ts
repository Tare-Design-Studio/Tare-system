import { createFolder, deleteFromDrive, foldersOfProject } from "@/lib/drive/client";
import { createServiceClient } from "@/lib/supabase/service";

const ROOT = "Projects Media";
const SUBFOLDER = { site_image: "Site Images", drawing: "Drawings" } as const;
type Kind = "root" | "project" | keyof typeof SUBFOLDER;

/**
 * ID of "Projects Media/<project>/Site Images" or ".../Drawings", created on
 * first use. Folders are found by a hidden project ID, not by name: project
 * names repeat, and people may rename or move a folder in Drive.
 */
export async function projectFolder(projectId: string, kind: keyof typeof SUBFOLDER): Promise<string> {
  const existing = await foldersOfProject(projectId);
  if (existing[kind]) return existing[kind];

  const parent =
    existing.project ?? (await create(projectId, "project", await folderName(projectId), await rootFolder()));
  return create(projectId, kind, SUBFOLDER[kind], parent);
}

// Tagged like a project, with "root" in place of the project ID.
async function rootFolder(): Promise<string> {
  return (await foldersOfProject("root")).root ?? create("root", "root", ROOT, "root");
}

// Photos posted together upload at the same moment and may each create the
// folder. The oldest one is kept, so they all end up in the same place.
async function create(projectId: string, kind: Kind, name: string, parent: string): Promise<string> {
  const mine = await createFolder(name, parent, { projectId, kind });
  const oldest = (await foldersOfProject(projectId))[kind] ?? mine;
  if (oldest !== mine) await deleteFromDrive(mine);
  return oldest;
}

// Different projects can share a name; the later ones become "Name (2)", "Name (3)".
async function folderName(projectId: string): Promise<string> {
  const service = createServiceClient();
  const { data: project } = await service.from("projects").select("name, tenant_id").eq("id", projectId).single();
  if (!project) throw new Error("Project not found");
  const { data: same } = await service
    .from("projects")
    .select("id")
    .eq("tenant_id", project.tenant_id)
    .eq("name", project.name)
    .order("created_at")
    .order("id");
  const n = (same ?? []).findIndex((p) => p.id === projectId);
  return n > 0 ? `${project.name} (${n + 1})` : project.name;
}
