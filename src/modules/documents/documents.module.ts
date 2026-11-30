import { Module } from '@nestjs/common';
import { SchoolFontController } from './school-font.controller';

/** TAFSD-623: shared document pieces that need a route (the school font for the webapp). */
@Module({ controllers: [SchoolFontController] })
export class DocumentsModule {}
