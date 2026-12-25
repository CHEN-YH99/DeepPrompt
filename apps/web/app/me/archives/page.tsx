import { ArchiveWorkspace } from "@/components/archive-workspace";

export default function ArchivesPage() {
  return <main className="shell">
    <section className="section" data-unit="UNIT / ARCHIVE-01">
      <div className="eyebrow">IMAGORA / CREATIVE ARCHIVE</div>
      <h1 className="section-title">作品归档与投稿</h1>
      <p className="lede">编辑生图草稿后提交发布，或处理其他创作者向你的提示词提交的作品。</p>
      <ArchiveWorkspace />
    </section>
  </main>;
}
