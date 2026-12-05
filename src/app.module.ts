import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { validateEnv } from './config/env.validation';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthModule } from './auth/auth.module';
import { GastosModule } from './gastos/gastos.module';
import { SueldosModule } from './sueldos/sueldos.module';
import { SueldosService } from './sueldos/sueldos.service';
import { SueldosController } from './sueldos/sueldos.controller';
import { NotesModule } from './notes/notes.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { StatsModule } from './stats/stats.module';
import { AutomationModule } from './automation/automation.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ResendModule } from './resend/resend.module';
import { RemindersService } from './reminders/reminders.service';
import { RemindersModule } from './reminders/reminders.module';
import { HistorialModule } from './historial/historial.module';
import { PrismaModule } from './prisma/prisma.module';
import { LedgerModule } from './ledger/ledger.module';
import { AccountsModule } from './accounts/accounts.module';
import { TransactionsModule } from './transactions/transactions.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { ReportsModule } from './reports/reports.module';
import { AiModule } from './ai/ai.module';
import { FxModule } from './fx/fx.module';
import { CardsModule } from './cards/cards.module';
import { AnalysisModule } from './analysis/analysis.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // En producción las variables deberían venir del hosting; .env.production se
      // sigue leyendo si existe, por compatibilidad con el despliegue anterior.
      envFilePath:
        process.env.NODE_ENV === 'production'
          ? ['.env.production']
          : process.env.NODE_ENV === 'test'
            ? ['.env.test']
            : ['.env.development', '.env'],
      validate: validateEnv,
    }),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 300 }],
      skipIf: () => process.env.NODE_ENV === 'test',
    }),
    EventEmitterModule.forRoot(), // Habilita el sistema de eventos a nivel global
    ScheduleModule.forRoot(), // Habilita cron jobs (@Cron)
    PrismaModule,
    LedgerModule, // núcleo contable (partida doble)
    AccountsModule,
    TransactionsModule,
    ReconciliationModule,
    ReportsModule,
    CardsModule, // tarjetas de crédito: cuotas, resúmenes, compromisos futuros
    AnalysisModule, // análisis: inflación, USD, estructura, desvíos, proyección
    FxModule, // cotización del dólar (ARS/USD) para cuentas en dólares
    AiModule, // IA real: proveedor LLM + herramientas tipadas sobre el ledger
    AuthModule,
    SueldosModule,
    GastosModule, // módulo CQRS — rutas en /gastos
    NotesModule,
    AnalyticsModule, // métricas avanzadas: burn rate, ahorro proyectado, categorías
    StatsModule, // pronóstico, anomalías y reglas de categoría (estadística, sin TensorFlow)
    AutomationModule, // motor de reglas + pipeline de eventos
    NotificationsModule,
    ResendModule,
    RemindersModule, // email (Nodemailer) · push (web-push) · in-app listo para conectar
    HistorialModule, // archivado mensual + exportación Excel
  ],
  controllers: [AppController, SueldosController],
  providers: [
    AppService,
    SueldosService,
    RemindersService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
