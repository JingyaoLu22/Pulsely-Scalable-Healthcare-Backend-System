var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
import 'reflect-metadata';
import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
let Clock = class Clock {
    now() { return 42; }
};
Clock = __decorate([
    Injectable()
], Clock);
let ProbeController = class ProbeController {
    clock;
    constructor(clock) {
        this.clock = clock;
    } // resolved by TYPE: needs design:paramtypes
    get() { return { now: this.clock.now() }; }
};
__decorate([
    Get(),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", []),
    __metadata("design:returntype", void 0)
], ProbeController.prototype, "get", null);
ProbeController = __decorate([
    Controller('probe'),
    __metadata("design:paramtypes", [Clock])
], ProbeController);
let AppModule = class AppModule {
};
AppModule = __decorate([
    Module({ providers: [Clock], controllers: [ProbeController] })
], AppModule);
console.log('design:paramtypes on ProbeController =', Reflect.getMetadata('design:paramtypes', ProbeController));
const app = await NestFactory.create(AppModule, { logger: ['error'] });
await app.listen(0, '127.0.0.1');
const url = await app.getUrl();
console.log('GET /probe →', await (await fetch(`${url}/probe`)).text());
await app.close();
void Inject;
