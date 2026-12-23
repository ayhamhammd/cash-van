import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { UsersModule } from '../users/users.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { Rep } from '../reps/entities/rep.entity';
import { Customer } from '../customers/entities/customer.entity';
import { RepTask } from './entities/rep-task.entity';
import { RepTaskTarget } from './entities/rep-task-target.entity';
import { RepTaskCompletion } from './entities/rep-task-completion.entity';
import { RepTasksService } from './rep-tasks.service';
import { RepTasksController } from './rep-tasks.controller';
import { MyTasksController } from './my-tasks.controller';

/** Daily tasks for salesmen: set from the dashboard, done on the phone. */
@Module({
  imports: [
    UsersModule,
    NotificationsModule,
    TypeOrmModule.forFeature([RepTask, RepTaskTarget, RepTaskCompletion, Rep, Customer]),
  ],
  controllers: [RepTasksController, MyTasksController],
  providers: [RepTasksService],
})
export class RepTasksModule {}
