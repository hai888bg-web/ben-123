import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { AdminSkillFileItem, AdminUploadSkillInput } from "@rakazo/contracts";
import { ADMIN_SKILL_MD_MAX_BYTES, ADMIN_SKILL_ZIP_MAX_BYTES } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import {
  Download,
  Eye,
  FileCode2,
  FilePlus2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import type { ChangeEvent } from "react";
import { useRef, useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function normalizeMdFileName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleaned) return "skill.md";
  return cleaned.toLowerCase().endsWith(".md") ? cleaned : `${cleaned}.md`;
}

export function AdminSkillsPage() {
  const queries = useSpaceQueries();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [viewing, setViewing] = useState<AdminSkillFileItem | null>(null);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("skill.md");
  const [draftContent, setDraftContent] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [revokeUrls, setRevokeUrls] = useState<string[]>([]);
  const nextRevokeUrl = revokeUrls[0] ?? null;

  useTimeout(
    () => {
      if (!nextRevokeUrl) return;
      URL.revokeObjectURL(nextRevokeUrl);
      setRevokeUrls((prev) => prev.slice(1));
    },
    nextRevokeUrl ? 1_000 : null,
    nextRevokeUrl ?? undefined,
  );

  const skillsQuery = useQuery({
    ...queries.admin.skills.list.queryOptions(),
    staleTime: 10_000,
  });

  const uploadSkillSave = useSave<AdminUploadSkillInput[]>({
    save: async (items, client) => {
      for (const item of items) {
        await client.admin.skills.upload(item);
      }
    },
    stale: [queries.admin.skills.list.queryKey()],
    onSaved: () => {
      setEditorOpen(false);
      setUploadError(null);
    },
  });

  const deleteSkillSave = useSave<{ name: string }>({
    save: ({ name }, client) => client.admin.skills.delete({ name }),
    stale: [queries.admin.skills.list.queryKey()],
    onSaved: () => {
      setDeletingName(null);
    },
  });

  const selectSkillSave = useSave<{ name: string | null }>({
    save: ({ name }, client) => client.admin.skills.selectAdmission({ name }),
    stale: [queries.admin.skills.list.queryKey()],
  });
  const downloadSkillSave = useSave<{ name: string }>({
    save: async ({ name }, client) => {
      const result = await client.admin.skills.download({ name });
      const bytes = Uint8Array.from(atob(result.content), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(
        new Blob([bytes], {
          type: name.toLowerCase().endsWith(".zip") ? "application/zip" : "text/markdown",
        }),
      );
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = result.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        setRevokeUrls((prev) => [...prev, url]);
      }
    },
  });

  async function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length === 0) return;

    setUploadError(null);
    const items: AdminUploadSkillInput[] = [];
    try {
      for (const file of selected) {
        const isZip = file.name.toLowerCase().endsWith(".zip");
        if (!isZip && !file.name.toLowerCase().endsWith(".md")) {
          setUploadError(`Tệp "${file.name}" phải là .md hoặc .zip.`);
          return;
        }
        const maxBytes = isZip ? ADMIN_SKILL_ZIP_MAX_BYTES : ADMIN_SKILL_MD_MAX_BYTES;
        if (file.size === 0 || file.size > maxBytes) {
          setUploadError(
            `Tệp "${file.name}" rỗng hoặc vượt quá giới hạn ${isZip ? "8 MB" : "512 KB"}.`,
          );
          return;
        }
        let content: string;
        if (isZip) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = "";
          for (let i = 0; i < bytes.length; i += 32768)
            binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
          content = btoa(binary);
        } else content = await file.text();
        items.push({
          name: isZip ? file.name : normalizeMdFileName(file.name),
          content,
          encoding: isZip ? "base64" : "utf8",
        });
      }
      if (items.length > 0) uploadSkillSave.run(items);
    } catch {
      setUploadError("Không đọc được tệp Skill.");
    }
  }

  function openNewSkillEditor() {
    setDraftName("skill.md");
    setDraftContent("");
    setUploadError(null);
    setEditorOpen(true);
  }

  const files = skillsQuery.data?.files ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Kho Skills bảo mật</h1>
          <p className="text-sm text-muted-foreground">
            Kho riêng trên máy chủ: nhận Markdown (.md) và ZIP chứa SKILL.md. Giữ nguyên gói ZIP và
            tệp phụ; chỉ Admin được xem hoặc tải bản gốc.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void skillsQuery.refetch()}
            disabled={skillsQuery.isFetching}
          >
            <RefreshCw
              className={`mr-1.5 size-4 ${skillsQuery.isFetching ? "animate-spin" : ""}`}
            />
            Làm mới
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.zip,text/markdown,application/zip,application/x-zip-compressed"
            multiple
            className="hidden"
            onChange={(event) => void handleFileInputChange(event)}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploadSkillSave.pending}
          >
            {uploadSkillSave.pending ? (
              <Loader2 className="mr-1.5 size-4 animate-spin" />
            ) : (
              <Upload className="mr-1.5 size-4" />
            )}
            Tải lên .md / .zip
          </Button>
          <Button type="button" size="sm" onClick={openNewSkillEditor}>
            <FilePlus2 className="mr-1.5 size-4" />
            Tạo skill mới
          </Button>
        </div>
      </div>

      {skillsQuery.data ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <ShieldCheck className="size-4" />
                Skill MCP bắt buộc:
                <Badge variant="secondary">
                  {skillsQuery.data.selectedSkillName || "Chưa chọn"}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {skillsQuery.data.gateEnabled
                  ? "Cổng MCP đang bật."
                  : "Cổng MCP chưa bật tại máy chủ."}{" "}
                Thu hồi lựa chọn sẽ chặn quy trình khi cổng MCP đang bật.
              </p>
            </div>
            {skillsQuery.data.selectedSkillName ? (
              <Button
                variant="outline"
                size="sm"
                disabled={selectSkillSave.pending}
                onClick={() => selectSkillSave.run({ name: null })}
              >
                Thu hồi lựa chọn
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {selectSkillSave.error || downloadSkillSave.error ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">
            {selectSkillSave.error?.message || downloadSkillSave.error?.message}
          </CardContent>
        </Card>
      ) : null}

      {uploadError || uploadSkillSave.error ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">
            {uploadError || uploadSkillSave.error?.message}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FileCode2 className="size-4" />
            Danh sách Skill (.md / .zip)
            <Badge variant="secondary">{files.length}</Badge>
          </CardTitle>
          <CardDescription>
            ZIP tối đa 8 MB, SKILL.md tối đa 512 KB. Gói chứa chính sách workflow-admission hợp lệ
            mới được chọn làm bước MCP bắt buộc; script không tự chạy khi tải lên.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {skillsQuery.isLoading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Đang tải danh sách skill...
            </div>
          ) : skillsQuery.isError ? (
            <p className="py-4 text-sm text-destructive">
              Không thể tải kho skills:{" "}
              {skillsQuery.error instanceof Error
                ? skillsQuery.error.message
                : "Kiểm tra quyền SUPER_ADMIN."}
            </p>
          ) : files.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-8 text-center">
              <p className="text-sm font-medium">Chưa có Skill nào trong kho.</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Nhấn "Tải lên .md / .zip" để thêm Skill hiện có hoặc tạo Markdown mới.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5">Tên file</th>
                    <th className="px-3 py-2.5">Dung lượng</th>
                    <th className="px-3 py-2.5">Cập nhật lúc</th>
                    <th className="px-3 py-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {files.map((file) => (
                    <tr key={file.name} className="hover:bg-muted/30">
                      <td className="px-3 py-3">
                        <div className="font-mono font-medium">{file.name}</div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          <Badge variant="secondary">{file.format.toUpperCase()}</Badge>
                          {file.format === "zip" ? (
                            <Badge variant="secondary">{file.entryPaths.length} tệp</Badge>
                          ) : null}
                          {file.selected ? (
                            <Badge>Đã chọn MCP</Badge>
                          ) : file.admissionCompatible ? (
                            <Badge variant="outline">Tương thích MCP</Badge>
                          ) : (
                            <Badge variant="outline">Lưu trữ</Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-muted-foreground">
                        {formatBytes(file.sizeBytes)}
                      </td>
                      <td className="px-3 py-3 text-muted-foreground">
                        {formatDateTime(file.updatedAt)}
                      </td>
                      <td className="px-3 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setViewing(file)}
                          >
                            <Eye className="mr-1 size-4" />
                            Xem
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={downloadSkillSave.pending}
                            onClick={() => downloadSkillSave.run({ name: file.name })}
                          >
                            <Download className="mr-1 size-4" /> Tải gốc
                          </Button>
                          {file.admissionCompatible && !file.selected ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={selectSkillSave.pending}
                              onClick={() => selectSkillSave.run({ name: file.name })}
                            >
                              <ShieldCheck className="mr-1 size-4" /> Chọn MCP
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setDeletingName(file.name)}
                          >
                            <Trash2 className="mr-1 size-4" />
                            Xóa
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Tạo hoặc cập nhật Skill (.md)</DialogTitle>
            <DialogDescription>
              Lưu trực tiếp vào thư mục private-skills trên máy chủ. Nếu trùng tên, tệp cũ sẽ được
              cập nhật.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="skill-filename">Tên file (.md)</Label>
              <Input
                id="skill-filename"
                placeholder="skill.md"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="skill-content">Nội dung quy chuẩn (Markdown)</Label>
              <Textarea
                id="skill-content"
                rows={12}
                className="font-mono text-xs"
                value={draftContent}
                onChange={(event) => setDraftContent(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditorOpen(false)}>
              Hủy
            </Button>
            <Button
              type="button"
              disabled={uploadSkillSave.pending || !draftName.trim() || !draftContent.trim()}
              onClick={() =>
                uploadSkillSave.run([
                  {
                    name: normalizeMdFileName(draftName),
                    content: draftContent,
                  },
                ])
              }
            >
              {uploadSkillSave.pending ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Lưu Skill
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={viewing !== null} onOpenChange={(open) => (!open ? setViewing(null) : null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-mono">{viewing?.name}</DialogTitle>
            <DialogDescription>
              Nội dung gốc chỉ hiển thị cho Quản trị viên tại trang này.
            </DialogDescription>
          </DialogHeader>
          {viewing?.format === "zip" ? (
            <div className="space-y-2 text-sm">
              <p>
                Điểm vào: <span className="font-mono">{viewing.entrypoint}</span>:{" "}
                {viewing.entryPaths.length} tệp, {formatBytes(viewing.expandedBytes)} sau giải nén.
              </p>
              <details className="rounded-lg border p-2">
                <summary className="cursor-pointer">Cấu trúc gói ZIP</summary>
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">
                  {viewing.entryPaths.join("\n")}
                </pre>
              </details>
              <p className="text-xs text-muted-foreground">
                Chỉ xem SKILL.md; tải bản gốc để chỉnh sửa các tệp và tải lại ZIP.
              </p>
            </div>
          ) : null}
          <pre className="max-h-[45vh] overflow-auto rounded-lg border border-border bg-muted/40 p-4 font-mono text-xs whitespace-pre-wrap">
            {viewing?.content}
          </pre>
          <DialogFooter>
            {viewing?.format === "md" ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (!viewing) return;
                  setDraftName(viewing.name);
                  setDraftContent(viewing.content);
                  setViewing(null);
                  setEditorOpen(true);
                }}
              >
                Chỉnh sửa
              </Button>
            ) : null}
            <Button type="button" onClick={() => setViewing(null)}>
              Đóng
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deletingName !== null}
        onOpenChange={(open) => (!open ? setDeletingName(null) : null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Xóa tệp skill?</DialogTitle>
            <DialogDescription>
              Bạn có chắc muốn xóa tệp <span className="font-mono font-medium">{deletingName}</span>{" "}
              khỏi kho private-skills không?
            </DialogDescription>
          </DialogHeader>
          {deleteSkillSave.error ? (
            <p className="text-xs text-destructive">{deleteSkillSave.error.message}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDeletingName(null)}>
              Hủy
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteSkillSave.pending || !deletingName}
              onClick={() => {
                if (deletingName) deleteSkillSave.run({ name: deletingName });
              }}
            >
              {deleteSkillSave.pending ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Xóa file
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
