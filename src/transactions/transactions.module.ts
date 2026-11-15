import { Module } from '@nestjs/common';
import {
  CategoriesController,
  ReportsController,
  TransactionsController,
} from './transactions.controller';
import { TransactionsService } from './transactions.service';

@Module({
  controllers: [
    TransactionsController,
    CategoriesController,
    ReportsController,
  ],
  providers: [TransactionsService],
  exports: [TransactionsService],
})
export class TransactionsModule {}
