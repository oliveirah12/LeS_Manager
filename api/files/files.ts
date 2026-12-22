import {
  BadRequestException, Controller, Delete, Get, Header, Inject, Injectable, NotFoundException, Param, Post, Req, StreamableFile, UnsupportedMediaTypeException, UploadedFile,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Authenticated, Require } from '../access/access';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { DailyTask, Database, idField, parse, serial } from '../shared';
import {
  attachmentHeader, hasBlockedExtension, hasExecutableSignature, hasImageExtension, imageType, matchesImageContent, productFileLimit, productImageLimit, productImageMessage,
  safeFileName, safeMimeType,
} from './rules';
import { FileStorage, newStorageKey } from './storage';
import { blockedFileMessage, FileUpload } from './upload';

const hour = 60 * 60 * 1000;
/** What leaves the API. The internal key stays private. */
const publicFile = {
  id: true, originalName: true, mimeType: true, sizeBytes: true, sha256: true, createdAt: true, createdBy: { select: { name: true } },
} as const;
/** A file without any of these owners is pending: it waits for a save to link it, or leaves with the hourly maintenance. */
const unowned = { product: { is: null }, productImage: { is: null }, purchaseDocument: { is: null }, companyLogo: { is: null } } satisfies Prisma.StoredFileWhereInput;
const fileValues = (file: { originalName: string; mimeType: string; sizeBytes: number; sha256: string }) => ({
  Arquivo: file.originalName, Tipo: file.mimeType, 'Tamanho (bytes)': file.sizeBytes, 'SHA-256': file.sha256,
});

@Injectable()
export class FileService {
  constructor(@Inject(Database) private db: Database, @Inject(FileStorage) private storage: FileStorage) {}

  /**
   * Keeps a received file. The row is written first and only becomes available once the
   * content is in place, so a failure at any step never shows a file that does not exist.
   * `link` ties the file to its owner in the same transaction.
   */
  async store(
    upload: Express.Multer.File, authorId: string, link: (tx: Prisma.TransactionClient, fileId: string) => Promise<void>,
    accepted?: { content: (name: string, head: Buffer) => boolean; message: string },
  ) {
    if (!upload.size) throw new BadRequestException('O arquivo está vazio.');
    const originalName = safeFileName(upload.originalname);
    if (hasBlockedExtension(originalName)) throw new UnsupportedMediaTypeException(blockedFileMessage);
    const { sha256, head } = await this.storage.inspect(upload.path);
    if (hasExecutableSignature(head)) throw new UnsupportedMediaTypeException(blockedFileMessage);
    if (accepted && !accepted.content(originalName, head)) throw new UnsupportedMediaTypeException(accepted.message);
    const storageKey = newStorageKey();
    const file = await serial(this.db, async tx => {
      const row = await tx.storedFile.create({
        data: { originalName, mimeType: safeMimeType(upload.mimetype), sizeBytes: upload.size, sha256, storageKey, createdById: authorId }, select: publicFile,
      });
      await link(tx, row.id);
      return row;
    });
    try {
      await this.storage.save(upload.path, storageKey);
      await this.db.storedFile.update({ where: { id: file.id }, data: { available: true } });
    } catch (error) {
      await this.purge([file.id]);
      throw error;
    }
    auditChange(null, fileValues(file));
    return file;
  }

  /**
   * Keeps a file that has no owner yet: the product form sends it before the product is saved.
   * Only the product save links it, and what is never linked leaves with the hourly maintenance.
   */
  async storePending(upload: Express.Multer.File, authorId: string, image: boolean) {
    const { createdBy, ...file } = await this.store(upload, authorId, async () => undefined, image ? { content: matchesImageContent, message: productImageMessage } : undefined);
    return { ...file, author: createdBy.name };
  }

  /**
   * Links pending files to a product inside the product save. Only the person who sent a file can link it,
   * and only while it has no owner. Returns the readable names before and after, for the audit.
   */
  async linkProductFiles(tx: Prisma.TransactionClient, productId: string, ids: string[], authorId: string) {
    const current = await tx.storedFile.findMany({ where: { available: true, product: { productId, kind: 'FILE' } }, select: { originalName: true } });
    const files = await this.claimPending(tx, ids, authorId);
    await tx.productFile.createMany({ data: files.map(file => ({ fileId: file.id, productId, kind: 'FILE' as const })) });
    const before = current.map(file => file.originalName).sort();
    return { before, after: [...before, ...files.map(file => file.originalName)].sort() };
  }

  /**
   * Links pending images as extra photos of a product, inside the product save. Each one passes the same checks as the main
   * image, so a file sent through the generic route never becomes a photo. Returns the names before and after, for the audit.
   */
  async linkProductPhotos(tx: Prisma.TransactionClient, productId: string, ids: string[], authorId: string) {
    const current = await tx.storedFile.findMany({ where: { available: true, product: { productId, kind: 'PHOTO' } }, select: { originalName: true } });
    const photos = [];
    for (const id of ids) photos.push(await this.claimImage(tx, id, authorId));
    await tx.productFile.createMany({ data: photos.map(file => ({ fileId: file.id, productId, kind: 'PHOTO' as const })) });
    const before = current.map(file => file.originalName).sort();
    return { before, after: [...before, ...photos.map(file => file.originalName)].sort() };
  }

  /**
   * Makes a pending image the product image inside the product save. The bytes are checked again, so a file
   * sent through the generic route never becomes an image. Purge `replaced` after the commit.
   */
  async linkProductImage(tx: Prisma.TransactionClient, productId: string, fileId: string, authorId: string) {
    const file = await this.claimImage(tx, fileId, authorId);
    const { imageFile } = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { imageFile: { select: { id: true, originalName: true } } } });
    if (imageFile) await tx.storedFile.update({ where: { id: imageFile.id }, data: { available: false } });
    await tx.product.update({ where: { id: productId }, data: { imageFileId: file.id } });
    return { before: imageFile?.originalName ?? null, after: file.originalName, replaced: imageFile?.id ?? null };
  }

  /**
   * Makes a pending image the company logo inside the letterhead save, or removes the logo with `null`.
   * Purge `replaced` after the commit.
   */
  async linkCompanyLogo(tx: Prisma.TransactionClient, fileId: string | null, authorId: string) {
    const file = fileId ? await this.claimImage(tx, fileId, authorId) : null;
    const { logoFile } = await tx.companySettings.findUniqueOrThrow({ where: { id: 'default' }, select: { logoFile: { select: { id: true, originalName: true } } } });
    if (logoFile) await tx.storedFile.update({ where: { id: logoFile.id }, data: { available: false } });
    await tx.companySettings.update({ where: { id: 'default' }, data: { logoFileId: file?.id ?? null } });
    return { before: logoFile?.originalName ?? null, after: file?.originalName ?? null, replaced: logoFile?.id ?? null };
  }

  /** Claims one pending file as an image. The bytes are checked again, so a file sent through the generic route never becomes an image. */
  private async claimImage(tx: Prisma.TransactionClient, fileId: string, authorId: string) {
    const [file] = await this.claimPending(tx, [fileId], authorId);
    if (file.sizeBytes > productImageLimit || !matchesImageContent(file.originalName, await this.head(file.storageKey))) {
      throw new UnsupportedMediaTypeException(productImageMessage);
    }
    return file;
  }

  private async claimPending(tx: Prisma.TransactionClient, ids: string[], authorId: string) {
    const files = await tx.storedFile.findMany({
      where: { id: { in: ids }, available: true, createdById: authorId, ...unowned },
      select: { id: true, originalName: true, sizeBytes: true, storageKey: true },
    });
    if (files.length !== new Set(ids).size) throw new NotFoundException('Um arquivo enviado não está mais disponível. Envie de novo.');
    return files;
  }

  /** The first bytes of a stored file, enough for the signature checks. */
  private async head(key: string) {
    const content = await this.storage.open(key);
    let head = Buffer.alloc(0);
    if (!content) return head;
    for await (const chunk of content) {
      head = Buffer.concat([head, chunk as Buffer]);
      if (head.length >= 64) break;
    }
    content.destroy();
    return head;
  }

  /** The temporary file is gone after a successful save; on any failure this clears it. */
  discard(upload: Express.Multer.File) { return this.storage.discard(upload.path); }

  /** Removes contents and rows of files already marked unavailable. What fails stays marked for the next maintenance. */
  async purge(ids: string[]) {
    const files = await this.db.storedFile.findMany({ where: { id: { in: ids }, available: false }, select: { id: true, storageKey: true } });
    for (const file of files) {
      try {
        await this.storage.remove(file.storageKey);
        await this.db.storedFile.delete({ where: { id: file.id } });
      } catch {
        console.error('Falha ao remover arquivo armazenado.');
      }
    }
  }

  /** Finishes uploads and removals that a crash interrupted, and clears pending files that no save linked. */
  async maintain() {
    await this.db.storedFile.updateMany({
      where: { available: true, updatedAt: { lt: new Date(Date.now() - hour) }, ...unowned },
      data: { available: false },
    });
    const stale = await this.db.storedFile.findMany({ where: { available: false, updatedAt: { lt: new Date(Date.now() - hour) } }, select: { id: true } });
    await this.purge(stale.map(file => file.id));
    if (process.env.FILE_STORAGE_DIR?.trim()) await this.storage.removeTemporaries(24 * hour);
  }

  async listForProduct(productId: string) {
    if (!await this.db.product.count({ where: { id: productId } })) throw new NotFoundException('Produto não encontrado.');
    const files = await this.db.storedFile.findMany({
      where: { available: true, product: { productId } }, select: { ...publicFile, product: { select: { kind: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return files.map(({ createdBy, product, ...file }) => ({ ...file, kind: product?.kind ?? 'FILE', author: createdBy.name }));
  }

  async attachToProduct(productId: string, upload: Express.Multer.File, authorId: string) {
    const product = await this.db.product.findUnique({ where: { id: productId }, select: { sku: true } });
    if (!product) throw new NotFoundException('Produto não encontrado.');
    auditContext({ Produto: product.sku });
    const { createdBy, ...file } = await this.store(upload, authorId, async (tx, fileId) => {
      // Checked again inside the transaction, in case the product was deleted during the upload.
      if (!await tx.product.count({ where: { id: productId } })) throw new NotFoundException('Produto não encontrado.');
      await tx.productFile.create({ data: { fileId, productId } });
    });
    return { ...file, author: createdBy.name };
  }

  openForProduct(productId: string, fileId: string) { return this.open({ id: fileId, product: { productId } }); }

  /** Only a photo is shown inline. A print file is always downloaded. */
  openProductPhoto(productId: string, fileId: string) { return this.open({ id: fileId, product: { productId, kind: 'PHOTO' } }); }

  /** Opens a file only through the link that authorizes it. */
  async open(where: Prisma.StoredFileWhereInput) {
    const file = await this.db.storedFile.findFirst({ where: { ...where, available: true }, select: { originalName: true, sizeBytes: true, storageKey: true } });
    const content = file && await this.storage.open(file.storageKey);
    if (!file || !content) throw new NotFoundException('Arquivo não encontrado.');
    return { name: file.originalName, size: file.sizeBytes, content };
  }

  async removeFromProduct(productId: string, fileId: string) {
    const product = await this.db.product.findUnique({ where: { id: productId }, select: { sku: true } });
    if (product) auditContext({ Produto: product.sku });
    return this.remove({ id: fileId, product: { productId } });
  }

  openProductImage(productId: string) { return this.open({ productImage: { id: productId } }); }

  openCompanyLogo() { return this.open({ companyLogo: { id: 'default' } }); }

  /** The new image is complete before it replaces the old one, so a failed upload keeps what was there. */
  async setProductImage(productId: string, upload: Express.Multer.File, authorId: string) {
    const product = await this.db.product.findUnique({ where: { id: productId }, select: { sku: true } });
    if (!product) throw new NotFoundException('Produto não encontrado.');
    auditContext({ Produto: product.sku });
    const { createdBy, ...file } = await this.store(upload, authorId, async () => undefined, { content: matchesImageContent, message: productImageMessage });
    let previous: string | null;
    try {
      previous = await serial(this.db, async tx => {
        const current = await tx.product.findUnique({ where: { id: productId }, select: { imageFileId: true } });
        if (!current) throw new NotFoundException('Produto não encontrado.');
        if (current.imageFileId) await tx.storedFile.update({ where: { id: current.imageFileId }, data: { available: false } });
        await tx.product.update({ where: { id: productId }, data: { imageFileId: file.id } });
        return current.imageFileId;
      });
    } catch (error) {
      await this.db.storedFile.update({ where: { id: file.id }, data: { available: false } });
      await this.purge([file.id]);
      throw error;
    }
    if (previous) await this.purge([previous]);
    return { ...file, author: createdBy.name };
  }

  async removeProductImage(productId: string) {
    const product = await this.db.product.findUnique({ where: { id: productId }, select: { sku: true } });
    if (product) auditContext({ Produto: product.sku });
    return this.remove({ productImage: { id: productId } });
  }

  /** Hides the file in a transaction and then clears its content. What a crash leaves behind, the maintenance finishes. */
  async remove(where: Prisma.StoredFileWhereInput) {
    const id = await serial(this.db, async tx => {
      const file = await tx.storedFile.findFirst({
        where: { ...where, available: true }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true, sha256: true },
      });
      if (!file) throw new NotFoundException('Arquivo não encontrado.');
      auditChange(fileValues(file), null);
      await tx.storedFile.update({ where: { id: file.id }, data: { available: false } });
      return file.id;
    });
    await this.purge([id]);
    return { id };
  }

  /** Part of the product deletion: call `purge` with the returned ids after the transaction commits. */
  async releaseProductFiles(tx: Prisma.TransactionClient, productId: string) {
    const links = await tx.productFile.findMany({ where: { productId }, select: { fileId: true, file: { select: { originalName: true, available: true } } } });
    const owner = await tx.product.findUnique({ where: { id: productId }, select: { imageFile: { select: { id: true, originalName: true, available: true } } } });
    const image = owner?.imageFile;
    const ids = [...links.map(link => link.fileId), ...(image ? [image.id] : [])];
    await tx.storedFile.updateMany({ where: { id: { in: ids } }, data: { available: false } });
    await tx.productFile.deleteMany({ where: { productId } });
    const names = [...links.map(link => link.file), ...(image ? [image] : [])].filter(file => file.available).map(file => file.originalName).sort();
    return { ids, names };
  }
}

@Injectable()
export class FileMaintenance extends DailyTask {
  constructor(@Inject(FileService) private files: FileService) { super(); }

  protected async run() {
    await this.files.maintain().catch(() => console.error('Falha na manutenção dos arquivos.'));
  }
}

/**
 * Uploads made before the product exists. Nothing is audited here: the file only enters the
 * catalog when the product save links it, and that save records its name.
 */
@Controller('catalog/uploads')
export class PendingUploadController {
  constructor(@Inject(FileService) private files: FileService) {}

  @Require('catalog:operate')
  @Audit(false)
  @Post('image')
  @FileUpload(productImageLimit, { name: hasImageExtension, message: productImageMessage })
  async image(@Req() request: Authenticated, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Envie uma imagem.');
    try {
      return await this.files.storePending(file, request.identity.id, true);
    } finally {
      await this.files.discard(file);
    }
  }

  @Require('catalog:operate')
  @Audit(false)
  @Post('file')
  @FileUpload(productFileLimit)
  async file(@Req() request: Authenticated, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Envie um arquivo.');
    try {
      return await this.files.storePending(file, request.identity.id, false);
    } finally {
      await this.files.discard(file);
    }
  }
}

/** An image for the page. The type comes from the checked extension, never from what the browser declared. */
export const inlineImage = (file: Awaited<ReturnType<FileService['open']>>) => new StreamableFile(file.content, { type: imageType(file.name), disposition: 'inline', length: file.size });

@Controller('catalog/products/:id/image')
export class ProductImageController {
  constructor(@Inject(FileService) private files: FileService) {}

  @Require('catalog:view')
  @Get()
  @Header('X-Content-Type-Options', 'nosniff')
  async show(@Param('id') id: string) { return inlineImage(await this.files.openProductImage(parse(idField, id))); }

  @Require('catalog:operate')
  @Audit('Enviar imagem do produto')
  @Post()
  @FileUpload(productImageLimit, { name: hasImageExtension, message: productImageMessage })
  async upload(@Req() request: Authenticated, @Param('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Envie uma imagem.');
    try {
      return await this.files.setProductImage(parse(idField, id), file, request.identity.id);
    } finally {
      await this.files.discard(file);
    }
  }

  @Require('catalog:operate')
  @Audit('Excluir imagem do produto')
  @Delete()
  remove(@Param('id') id: string) { return this.files.removeProductImage(parse(idField, id)); }
}

@Controller('catalog/products/:id/files')
export class ProductFilesController {
  constructor(@Inject(FileService) private files: FileService) {}

  @Require('catalog:view')
  @Get()
  list(@Param('id') id: string) { return this.files.listForProduct(parse(idField, id)); }

  @Require('catalog:view')
  @Get(':fileId/photo')
  @Header('X-Content-Type-Options', 'nosniff')
  async photo(@Param('id') id: string, @Param('fileId') fileId: string) {
    return inlineImage(await this.files.openProductPhoto(parse(idField, id), parse(idField, fileId)));
  }

  @Require('catalog:view')
  @Get(':fileId/download')
  @Header('X-Content-Type-Options', 'nosniff')
  async download(@Param('id') id: string, @Param('fileId') fileId: string) {
    const file = await this.files.openForProduct(parse(idField, id), parse(idField, fileId));
    // Always generic binary: the browser saves the file and never runs or renders it.
    return new StreamableFile(file.content, { type: 'application/octet-stream', disposition: attachmentHeader(file.name), length: file.size });
  }

  // The guard runs before the upload, so a refused profile never writes to the disk.
  @Require('catalog:operate')
  @Audit('Enviar arquivo do produto')
  @Post()
  @FileUpload(productFileLimit)
  async upload(@Req() request: Authenticated, @Param('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('Envie um arquivo.');
    try {
      return await this.files.attachToProduct(parse(idField, id), file, request.identity.id);
    } finally {
      await this.files.discard(file);
    }
  }

  @Require('catalog:operate')
  @Audit('Excluir arquivo do produto')
  @Delete(':fileId')
  remove(@Param('id') id: string, @Param('fileId') fileId: string) {
    return this.files.removeFromProduct(parse(idField, id), parse(idField, fileId));
  }
}
