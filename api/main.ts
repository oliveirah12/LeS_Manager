import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { Global, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AccessController, AccessGuard, AccessService, SessionCleanup } from './access/access';
import { proxySetting } from './access/attempts';
import { AuditController } from './audit/audit';
import { AuditInterceptor, AuditRetention } from './audit/recorder';
import { CatalogController, CatalogService } from './catalog/catalog';
import { PricingService } from './catalog/pricing';
import { ProductController, ProductService } from './catalog/products';
import { RecipeController, RecipeService } from './catalog/recipe';
import { FileMaintenance, FileService, PendingUploadController, ProductFilesController, ProductImageController } from './files/files';
import { DiskFileStorage, FileStorage } from './files/storage';
import { BankConnectionService } from './finance/connection';
import { FinanceController, FinanceService } from './finance/finance';
import { HealthController } from './health';
import { ProductionCorrectionController, ProductionCorrectionService } from './production/corrections';
import { PlateCorrectionController, PlateCorrectionService } from './production/plate-corrections';
import { PlateLifecycleController, PlateLifecycleService } from './production/plate-lifecycle';
import { ProductionOrderController, ProductionOrderService } from './production/orders';
import { PaymentMethodController, PaymentMethodService } from './production/payments';
import { ProductionController, ProductionService } from './production/production';
import { ProductionSummaryController, ProductionSummaryService } from './production/summary';
import { PurchaseDocumentController, PurchaseDocumentSearch, PurchaseDocumentSearchController, PurchaseDocumentService } from './purchases/documents';
import { PurchaseController, PurchaseService } from './purchases/purchases';
import { PurchaseCorrectionController, PurchaseCorrectionService } from './purchases/corrections';
import { CompanyController, CompanyService } from './registrations/company';
import { CustomerController, CustomerService } from './customers/customers';
import { CostItemController, CostItemService } from './registrations/costs';
import { QuoteController, QuoteService } from './quotes/quotes';
import { SaleController, SaleService } from './sales/sales';
import { BankMatchController, BankMatchService } from './receivables/bank-match';
import { ReceivableController, ReceivableService } from './receivables/receivables';
import { SupplierController, SupplierService } from './purchases/suppliers';
import { Database, DatabaseErrors } from './shared';
import { StockController } from './stock/controller';
import { PreviewCleanup, StockService } from './stock/stock';

@Global()
@Module({ providers: [Database], exports: [Database] })
class PersistenceModule {}

@Module({ controllers: [AccessController], providers: [AccessService, SessionCleanup, { provide: APP_GUARD, useClass: AccessGuard }] })
class AccessModule {}

@Module({
  controllers: [PendingUploadController, ProductFilesController, ProductImageController],
  providers: [FileService, FileMaintenance, { provide: FileStorage, useClass: DiskFileStorage }],
  exports: [FileService],
})
class FilesModule {}

@Module({ imports: [FilesModule], controllers: [CatalogController, ProductController, RecipeController], providers: [CatalogService, ProductService, RecipeService, PricingService], exports: [CatalogService, PricingService] })
class CatalogModule {}

@Module({ imports: [CatalogModule, FilesModule], controllers: [StockController], providers: [StockService, PreviewCleanup], exports: [StockService] })
class StockModule {}

@Module({ controllers: [FinanceController], providers: [FinanceService, BankConnectionService] })
class FinanceModule {}

@Module({
  imports: [StockModule], controllers: [ProductionController, ProductionCorrectionController, PlateCorrectionController, PlateLifecycleController, ProductionOrderController, PaymentMethodController, ProductionSummaryController],
  providers: [ProductionService, ProductionOrderService, ProductionCorrectionService, PlateCorrectionService, PlateLifecycleService, PaymentMethodService, ProductionSummaryService],
  exports: [ProductionOrderService],
})
class ProductionModule {}

@Module({
  imports: [StockModule, FilesModule], controllers: [PurchaseController, PurchaseCorrectionController, PurchaseDocumentController, PurchaseDocumentSearchController, SupplierController],
  providers: [PurchaseService, PurchaseCorrectionService, PurchaseDocumentService, PurchaseDocumentSearch, SupplierService],
})
class PurchasesModule {}

@Module({ imports: [FilesModule], controllers: [CompanyController, CostItemController], providers: [CompanyService, CostItemService], exports: [CompanyService] })
class RegistrationsModule {}

@Module({ controllers: [CustomerController], providers: [CustomerService], exports: [CustomerService] })
class CustomersModule {}

@Module({ imports: [StockModule, RegistrationsModule, FilesModule], controllers: [SaleController, ReceivableController, BankMatchController], providers: [SaleService, ReceivableService, BankMatchService], exports: [SaleService] })
class SalesModule {}

@Module({ imports: [ProductionModule, SalesModule, RegistrationsModule, FilesModule], controllers: [QuoteController], providers: [QuoteService] })
class QuotesModule {}

@Module({ controllers: [AuditController], providers: [AuditRetention] })
class AuditModule {}

@Module({
  imports: [PersistenceModule, AccessModule, CatalogModule, StockModule, FinanceModule, ProductionModule, PurchasesModule, RegistrationsModule, CustomersModule, QuotesModule, SalesModule, AuditModule],
  controllers: [HealthController],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'] });
  // The default of 5 minutes would cut a 100 MB attachment on a slow connection.
  app.getHttpServer().requestTimeout = 30 * 60 * 1000;
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new DatabaseErrors());
  app.useGlobalInterceptors(new AuditInterceptor());
  app.use('/api', (_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  // Behind the HTTPS proxy, the client address comes from X-Forwarded-For.
  const trustProxy = proxySetting();
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  const web = resolve(__dirname, '../web');
  if (existsSync(resolve(web, 'index.html'))) app.useStaticAssets(web);
  return app;
}

async function main() {
  const app = await createApp();
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, process.env.HOST ?? '127.0.0.1');
  console.log('LeS Manager em http://localhost:' + port);
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
